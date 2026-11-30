import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../lib/AuthContext'
import { supabase } from '../lib/supabaseClient'
import { Printer, Loader2 } from 'lucide-react'

function rentangTanggalPeriode(tahunAjaran, semester) {
  if (!tahunAjaran) return null
  const bagian = tahunAjaran.split('/')
  if (bagian.length !== 2) return null

  const tahunAwal = parseInt(bagian[0], 10)
  const tahunAkhir = parseInt(bagian[1], 10)
  if (isNaN(tahunAwal) || isNaN(tahunAkhir)) return null

  if (semester === 'Genap') {
    return { mulai: `${tahunAkhir}-01-01`, selesai: `${tahunAkhir}-06-30` }
  }
  return { mulai: `${tahunAwal}-07-01`, selesai: `${tahunAwal}-12-31` }
}

function formatTanggalLahir(tgl) {
  if (!tgl) return null
  try {
    return new Date(tgl).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })
  } catch {
    return tgl
  }
}

// Predikat dari nilai angka — sama dengan legenda yang dipakai di Nilai.jsx
function predikatDariNilai(nilai) {
  if (nilai === null || nilai === undefined || nilai === '') return null
  const n = Number(nilai)
  if (isNaN(n)) return null
  if (n >= 90) return 'A'
  if (n >= 75) return 'B'
  if (n >= 60) return 'C'
  return 'D'
}

// Bobot komponen nilai untuk menghitung Nilai Akhir per mapel per
// kompetensi — HARUS sama persis dengan BOBOT_JENIS_NILAI di Rapor.jsx,
// supaya angka Nilai Akhir yang tercetak di lembar rapor konsisten dengan
// yang ditampilkan guru di tab Ringkasan Nilai. UH tidak diberi bobot
// (tidak ikut dihitung ke Nilai Akhir) — hanya menambah data pendukung.
const BOBOT_JENIS_NILAI = { Tugas: 0.2, UTS: 0.3, UAS: 0.5 }

// Menghitung Nilai Akhir tertimbang dari kumpulan nilai per jenis
// (mis. { Tugas: [80,85], UTS: [78], UAS: [90] }). Kalau salah satu jenis
// belum ada nilainya sama sekali, bobotnya TIDAK dianggap 0 — melainkan
// ditiadakan dari perhitungan dan bobot yang tersisa dinormalisasi ulang,
// supaya guru yang belum sempat input UAS misalnya tidak dirugikan nilai
// akhirnya jadi kekecilan secara tidak adil. null kalau semua jenis kosong.
function nilaiAkhirTertimbang(perJenis) {
  let totalNilaiBerbobot = 0
  let totalBobotTerpakai = 0
  for (const [jenis, bobot] of Object.entries(BOBOT_JENIS_NILAI)) {
    const arr = perJenis[jenis]
    if (arr && arr.length > 0) {
      const rataJenis = arr.reduce((a, b) => a + b, 0) / arr.length
      totalNilaiBerbobot += rataJenis * bobot
      totalBobotTerpakai += bobot
    }
  }
  if (totalBobotTerpakai === 0) return null
  return (totalNilaiBerbobot / totalBobotTerpakai).toFixed(1)
}

// BARU — Ambil SEMUA baris dari sebuah query dengan paginasi 1000 baris,
// karena Supabase membatasi hasil per request (default 1000) sedangkan
// nilai satu kelas penuh (siswa × mapel × jenis × 2 kompetensi) bisa lebih.
// `buat` = fungsi yang mengembalikan query baru tiap dipanggil.
async function ambilSemuaBaris(buat) {
  const hasil = []
  for (let dari = 0; ; dari += 1000) {
    const { data, error } = await buat().order('id').range(dari, dari + 999)
    if (error) return null
    hasil.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return hasil
}

export default function RaporCetak() {
  const [searchParams] = useSearchParams()
  // FIX (kop/data sekolah tidak sinkron): sebelumnya sekolah_id diambil
  // dari siswaRow.sekolah_id, tapi kolom itu ternyata kosong/null di
  // tabel siswa — makanya profil_sekolah selalu gagal ditemukan padahal
  // data siswa & wali kelas (yang tidak butuh sekolah_id) tetap sinkron.
  // Sekarang sekolahId diambil dari useAuth() (akun yang sedang login),
  // sama seperti pola yang sudah teruji di LaporanNominatifPegawai.jsx
  // dan halaman lain (Galeri, Sidebar). siswaRow?.sekolah_id tetap
  // dipakai sebagai fallback kalau suatu saat kolom itu sudah diisi.
  const {
    sekolahId: sekolahIdSaya,
    isOrangTua,
    getAnakSaya,
    loading: authLoading,
  } = useAuth()
  const siswaId = searchParams.get('siswaId')
  const semester = searchParams.get('semester')
  const tahunAjaran = searchParams.get('tahunAjaran')

  const [loading, setLoading] = useState(true)
  const [aksesDitolak, setAksesDitolak] = useState(false)
  const [siswa, setSiswa] = useState(null)
  const [nilai, setNilai] = useState([])
  const [presensi, setPresensi] = useState({ hadir: 0, izin: 0, sakit: 0, alpa: 0 })
  const [capaianList, setCapaianList] = useState([])
  const [p5List, setP5List] = useState([])
  const [ekskulList, setEkskulList] = useState([])
  const [catatan, setCatatan] = useState(null)
  const [sekolah, setSekolah] = useState(null)
  const [logoUrl, setLogoUrl] = useState('')
  const [fotoSiswaUrl, setFotoSiswaUrl] = useState('')
  // BARU — { rank, total, rata } atau null kalau belum bisa dihitung
  const [peringkat, setPeringkat] = useState(null)

  useEffect(() => {
    if (!siswaId || !semester || !tahunAjaran) {
      setLoading(false)
      return
    }
    // Tunggu profil auth (role dsb) selesai dimuat dulu, supaya
    // pengecekan akses orang_tua di bawah tidak sempat kelewat/keliru
    // (sekaligus mencegah data rapor kelihatan sekilas sebelum sempat
    // diverifikasi).
    if (authLoading) return
    verifikasiAksesLaluMuat()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siswaId, semester, tahunAjaran, sekolahIdSaya, authLoading, isOrangTua])

  // Penjagaan akses: akun orang_tua hanya boleh melihat rapor anaknya
  // sendiri (status "aktif" di tabel orang_tua_siswa lewat getAnakSaya()).
  // Tanpa ini, siswaId di URL bisa diganti bebas dan orang tua bisa
  // melihat rapor siswa lain — role lain (guru/admin) tidak terkena
  // pengecekan ini, tetap seperti semula.
  async function verifikasiAksesLaluMuat() {
    if (isOrangTua) {
      const { data } = await getAnakSaya()
      const anakSah = (data || []).some(
        (a) => a.status === 'aktif' && a.siswa?.id === siswaId
      )
      if (!anakSah) {
        setAksesDitolak(true)
        setLoading(false)
        return
      }
    }
    muatSemua()
  }

  // BARU — Hitung peringkat siswa di kelasnya.
  // Skor tiap siswa = rata-rata semua Nilai Akhir (Pengetahuan + Keterampilan,
  // semua mapel) pada semester & tahun ajaran yang sama. Untuk tiap mapel &
  // kompetensi dipakai pola yang sama dengan lembar rapor:
  // capaian_mapel.nilai_akhir (final manual) kalau ada, kalau tidak hitungan
  // otomatis Tugas 20% + UTS 30% + UAS 50% dari tabel nilai.
  // Nilai sama -> peringkat sama (1,1,3,...).
  // Kalau RLS tidak mengizinkan membaca nilai teman sekelas (mis. akun orang
  // tua), peringkat tidak ditampilkan — bagian itu hanya menampilkan
  // "belum tersedia", rapor lainnya tetap normal.
  async function hitungPeringkatKelas(siswaRow) {
    setPeringkat(null)
    if (!siswaRow?.kelas_id) return

    const { data: temanKelas, error: errTeman } = await supabase
      .from('siswa')
      .select('id')
      .eq('kelas_id', siswaRow.kelas_id)
      .eq('status', 'aktif')
    if (errTeman) return
    const ids = (temanKelas || []).map((t) => t.id)
    if (ids.length === 0 || !ids.includes(siswaRow.id)) return

    const [nilaiSemua, capaianSemua] = await Promise.all([
      ambilSemuaBaris(() =>
        supabase
          .from('nilai')
          .select('siswa_id, mata_pelajaran, kompetensi, jenis, nilai')
          .eq('semester', semester)
          .eq('tahun_ajaran', tahunAjaran)
          .in('siswa_id', ids)
      ),
      ambilSemuaBaris(() =>
        supabase
          .from('capaian_mapel')
          .select('siswa_id, mata_pelajaran, jenis, nilai_akhir')
          .eq('semester', semester)
          .eq('tahun_ajaran', tahunAjaran)
          .in('siswa_id', ids)
      ),
    ])
    if (nilaiSemua === null || capaianSemua === null) return

    // kunci `${siswaId}|${mapel}|${kompetensi}` -> data
    const mentah = {}
    const manual = {}
    const kunciSet = new Set()

    for (const n of nilaiSemua) {
      const kk = n.kompetensi === 'Keterampilan' ? 'Keterampilan' : 'Pengetahuan'
      const kunci = `${n.siswa_id}|${n.mata_pelajaran}|${kk}`
      if (!mentah[kunci]) mentah[kunci] = { Tugas: [], UH: [], UTS: [], UAS: [] }
      const jj = ['Tugas', 'UH', 'UTS', 'UAS'].includes(n.jenis) ? n.jenis : 'Tugas'
      mentah[kunci][jj].push(n.nilai)
      kunciSet.add(kunci)
    }
    for (const c of capaianSemua) {
      if (c.nilai_akhir === null || c.nilai_akhir === undefined) continue
      const kk = c.jenis === 'Keterampilan' ? 'Keterampilan' : 'Pengetahuan'
      const kunci = `${c.siswa_id}|${c.mata_pelajaran}|${kk}`
      manual[kunci] = Number(c.nilai_akhir)
      kunciSet.add(kunci)
    }

    // siswaId -> daftar nilai akhir (angka)
    const kumpulan = {}
    for (const kunci of kunciSet) {
      const idSiswa = kunci.split('|')[0]
      let akhir = null
      if (manual[kunci] !== undefined && !isNaN(manual[kunci])) {
        akhir = manual[kunci]
      } else if (mentah[kunci]) {
        const otomatis = nilaiAkhirTertimbang(mentah[kunci])
        if (otomatis !== null) akhir = Number(otomatis)
      }
      if (akhir === null || isNaN(akhir)) continue
      if (!kumpulan[idSiswa]) kumpulan[idSiswa] = []
      kumpulan[idSiswa].push(akhir)
    }

    const rataPerSiswa = {}
    Object.entries(kumpulan).forEach(([id, arr]) => {
      rataPerSiswa[id] = Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100
    })

    const rataSaya = rataPerSiswa[siswaRow.id]
    if (rataSaya === undefined) return

    const semuaRata = Object.values(rataPerSiswa)
    const rank = 1 + semuaRata.filter((r) => r > rataSaya).length
    setPeringkat({ rank, total: semuaRata.length, rata: rataSaya })
  }

  async function muatSemua() {
    setLoading(true)

    // Ambil siswa dulu (RLS sudah membatasi ke sekolah sendiri lewat
    // siswa.sekolah_id kalau ada) — data siswa & wali kelas di sini
    // TIDAK bergantung pada sekolah_id sama sekali, jadi selalu sinkron
    // apa pun kondisinya.
    const { data: siswaRow } = await supabase
      .from('siswa')
      // + sekolah_id di kolom guru (wali_kelas) — sumber fallback ketiga
      // untuk sekolah_id: kolom ini SUDAH terbukti terisi & dipakai di
      // LaporanNominatifPegawai.jsx, tidak seperti profil.sekolah_id yang
      // ternyata kosong untuk akun guru.
      .select('*, kelas(nama_kelas, wali_kelas:guru!wali_kelas_id(nama_lengkap, nip, sekolah_id))')
      .eq('id', siswaId)
      .single()

    setSiswa(siswaRow || null)
    if (siswaRow?.foto_path) {
      const { data: pub } = supabase.storage.from('foto-siswa').getPublicUrl(siswaRow.foto_path)
      setFotoSiswaUrl(pub.publicUrl)
    }

    const periode = rentangTanggalPeriode(tahunAjaran, semester)
    let queryPresensi = supabase.from('presensi_siswa').select('status').eq('siswa_id', siswaId)
    if (periode) {
      queryPresensi = queryPresensi.gte('tanggal', periode.mulai).lte('tanggal', periode.selesai)
    }

    // Rantai fallback sekolah_id, dari yang paling diutamakan:
    // 1) sekolahId dari akun yang login (useAuth) — kosong untuk akun guru
    // 2) siswaRow.sekolah_id — kosong juga (dikonfirmasi user)
    // 3) siswaRow.kelas.wali_kelas.sekolah_id — kolom guru.sekolah_id,
    //    sudah terbukti selalu terisi (dipakai di LaporanNominatifPegawai.jsx)
    const idSekolahDipakai =
      sekolahIdSaya || siswaRow?.sekolah_id || siswaRow?.kelas?.wali_kelas?.sekolah_id

    let profilQuery = supabase.from('profil_sekolah').select('*')
    profilQuery = idSekolahDipakai
      ? profilQuery.eq('sekolah_id', idSekolahDipakai).maybeSingle()
      : profilQuery.limit(0) // tidak ada sekolah_id sama sekali -> jangan tampilkan profil siapa pun

    const [
      { data: nilaiRows },
      { data: presensiRows },
      { data: capaianRows },
      { data: p5Rows },
      { data: ekskulRows },
      { data: catatanRow },
      { data: sekolahRow },
    ] = await Promise.all([
      supabase
        .from('nilai')
        // + kompetensi & jenis, supaya nilai bisa dipecah per Pengetahuan/
        // Keterampilan dan dihitung dengan bobot Tugas/UTS/UAS yang sama
        // seperti di tab Ringkasan Nilai halaman Rapor.jsx.
        .select('mata_pelajaran, kompetensi, jenis, nilai')
        .eq('siswa_id', siswaId)
        .eq('semester', semester)
        .eq('tahun_ajaran', tahunAjaran),
      queryPresensi,
      supabase
        .from('capaian_mapel')
        // + jenis, untuk mencocokkan deskripsi ke kolom Pengetahuan/
        // Keterampilan + nilai_akhir & predikat — kalau sudah difinalisasi
        // manual oleh wali kelas lewat tab Rekap Nilai, nilai itu yang
        // dipakai untuk cetak; kalau masih null, dipakai hitungan otomatis
        // dari nilai mentah seperti sebelumnya (lihat barisMapel di bawah).
        .select('mata_pelajaran, jenis, deskripsi_capaian, nilai_akhir, predikat')
        .eq('siswa_id', siswaId)
        .eq('semester', semester)
        .eq('tahun_ajaran', tahunAjaran),
      supabase
        .from('rapor_p5')
        .select('tema, dimensi, sub_elemen, capaian')
        .eq('siswa_id', siswaId)
        .eq('semester', semester)
        .eq('tahun_ajaran', tahunAjaran)
        .order('tema'),
      supabase
        .from('ekstrakurikuler_nilai')
        .select('nama_ekstrakurikuler, predikat, keterangan')
        .eq('siswa_id', siswaId)
        .eq('semester', semester)
        .eq('tahun_ajaran', tahunAjaran),
      supabase
        .from('catatan_siswa')
        .select('catatan, tinggi_badan, berat_badan, kondisi_kesehatan, keputusan')
        .eq('siswa_id', siswaId)
        .eq('semester', semester)
        .eq('tahun_ajaran', tahunAjaran)
        .maybeSingle(),
      profilQuery,
    ])

    setSekolah(sekolahRow || null)
    if (sekolahRow?.logo_path) {
      const { data: pub } = supabase.storage.from('profil-sekolah').getPublicUrl(sekolahRow.logo_path)
      setLogoUrl(pub.publicUrl)
    } else {
      setLogoUrl('')
    }

    setNilai(nilaiRows || [])
    const rekap = { hadir: 0, izin: 0, sakit: 0, alpa: 0 }
    for (const p of presensiRows || []) {
      if (rekap[p.status] !== undefined) rekap[p.status]++
    }
    setPresensi(rekap)
    setCapaianList(capaianRows || [])
    setP5List(p5Rows || [])
    setEkskulList(ekskulRows || [])
    setCatatan(catatanRow || null)
    setLoading(false)

    // BARU — peringkat dihitung setelah rapor tampil, supaya tidak
    // memperlambat pemuatan halaman utama. Galat di sini diabaikan.
    try {
      await hitungPeringkatKelas(siswaRow)
    } catch {
      setPeringkat(null)
    }
  }

  // ---------- Rekap nilai per mapel, dipecah Pengetahuan/Keterampilan, lalu
  // digabung per jenis (Tugas/UH/UTS/UAS) supaya bisa dihitung dengan
  // bobot yang sama seperti tab Ringkasan Nilai di halaman Rapor.jsx.
  const rekapPerMapelKompetensi = {}
  for (const n of nilai) {
    if (!rekapPerMapelKompetensi[n.mata_pelajaran]) {
      rekapPerMapelKompetensi[n.mata_pelajaran] = {
        Pengetahuan: { Tugas: [], UH: [], UTS: [], UAS: [] },
        Keterampilan: { Tugas: [], UH: [], UTS: [], UAS: [] },
      }
    }
    const kk = n.kompetensi === 'Keterampilan' ? 'Keterampilan' : 'Pengetahuan'
    // Jenis yang tidak dikenal (data lama/tidak standar) dianggap Tugas
    // supaya tetap ikut terhitung, bukan hilang begitu saja dari rekap.
    const jj = ['Tugas', 'UH', 'UTS', 'UAS'].includes(n.jenis) ? n.jenis : 'Tugas'
    rekapPerMapelKompetensi[n.mata_pelajaran][kk][jj].push(n.nilai)
  }

  const semuaMapel = [
    ...new Set([
      ...Object.keys(rekapPerMapelKompetensi),
      ...capaianList.map((c) => c.mata_pelajaran),
    ]),
  ]

  const barisMapel = semuaMapel.map((mapel) => {
    const rr = rekapPerMapelKompetensi[mapel] || {
      Pengetahuan: { Tugas: [], UH: [], UTS: [], UAS: [] },
      Keterampilan: { Tugas: [], UH: [], UTS: [], UAS: [] },
    }
    const capaianPengetahuan = capaianList.find((c) => c.mata_pelajaran === mapel && c.jenis === 'Pengetahuan')
    const capaianKeterampilan = capaianList.find((c) => c.mata_pelajaran === mapel && c.jenis === 'Keterampilan')

    const nilaiPengetahuanOtomatis = nilaiAkhirTertimbang(rr.Pengetahuan)
    const nilaiKeterampilanOtomatis = nilaiAkhirTertimbang(rr.Keterampilan)

    // Nilai final: kalau sudah difinalisasi manual oleh wali kelas lewat
    // tab Rekap Nilai (capaian_mapel.nilai_akhir terisi), pakai nilai itu
    // — kalau tidak (masih null), pakai hitungan otomatis dari nilai
    // mentah seperti sebelumnya. Pola coalesce(nilai_akhir, otomatis) ini
    // harus konsisten dengan tab Rekap Nilai di Rapor.jsx.
    const pengetahuanManual = capaianPengetahuan?.nilai_akhir !== null && capaianPengetahuan?.nilai_akhir !== undefined
    const keterampilanManual = capaianKeterampilan?.nilai_akhir !== null && capaianKeterampilan?.nilai_akhir !== undefined

    const nilaiPengetahuan = pengetahuanManual ? capaianPengetahuan.nilai_akhir : nilaiPengetahuanOtomatis
    const nilaiKeterampilan = keterampilanManual ? capaianKeterampilan.nilai_akhir : nilaiKeterampilanOtomatis

    const predikatPengetahuan = pengetahuanManual
      ? capaianPengetahuan.predikat
      : predikatDariNilai(nilaiPengetahuanOtomatis)
    const predikatKeterampilan = keterampilanManual
      ? capaianKeterampilan.predikat
      : predikatDariNilai(nilaiKeterampilanOtomatis)

    return {
      mapel,
      pengetahuan: {
        nilai: nilaiPengetahuan,
        predikat: predikatPengetahuan,
        deskripsi: capaianPengetahuan?.deskripsi_capaian || '',
        manual: pengetahuanManual,
      },
      keterampilan: {
        nilai: nilaiKeterampilan,
        predikat: predikatKeterampilan,
        deskripsi: capaianKeterampilan?.deskripsi_capaian || '',
        manual: keterampilanManual,
      },
    }
  })

  if (!siswaId || !semester || !tahunAjaran) {
    return (
      <div className="p-10 text-center text-ink-700/60">
        Parameter siswa, semester, atau tahun ajaran tidak lengkap. Buka halaman ini dari menu Rapor.
      </div>
    )
  }

  if (aksesDitolak) {
    return (
      <div className="p-10 text-center text-ink-700/60">
        Anda tidak memiliki akses untuk melihat rapor siswa ini.
      </div>
    )
  }

  if (loading || authLoading) {
    return (
      <div className="p-10 flex items-center justify-center gap-2 text-ink-700/60">
        <Loader2 size={18} className="animate-spin" /> Memuat rapor...
      </div>
    )
  }

  if (!siswa) {
    return <div className="p-10 text-center text-ink-700/60">Data siswa tidak ditemukan.</div>
  }

  return (
    <div className="min-h-screen bg-ink-950/5 py-8 print:bg-white print:py-0 print:min-h-0">
      {/*
        FIX (halaman kosong saat cetak): sebelumnya div .lembar-cetak di
        bawah ini TIDAK memakai class "print-only", padahal index.css
        global memakai .print-only { position: fixed } sebagai mekanisme
        utama yang menentukan konten apa yang benar-benar tampil saat mode
        print (persis akar masalah yang sama dengan bug rekap ijazah
        sebelumnya). Tanpa class print-only, ketiga halaman rapor ini
        dianggap bukan konten cetak -> hasil cetak jadi kosong.
        Sekarang ditambahkan class print-only ke tiap .lembar-cetak, plus
        override CSS berikut mengikuti pola yang sudah teruji di
        LaporanPendidikanGuru.jsx:
        - override position ke static (menggantikan position:fixed bawaan
          index.css) supaya 3 halaman rapor bisa tersusun normal & saling
          page-break, bukan saling menumpuk/hilang;
        - override @media screen supaya tetap tampil normal di layar
          (preview), karena index.css bisa saja menyembunyikan .print-only
          di layar secara default.

        FIX (responsif Android): halaman rapor ini didesain fix 800px
        untuk ukuran kertas A4 — di layar sempit (HP Android) kolom grid
        identitas & tabel nilai yang pakai lebar px tetap jadi "diperas"
        sampai tumpang tindih/terpotong kalau dipaksa reflow. Daripada
        mengubah layout cetaknya (nanti hasil PDF ikut berubah), tiap
        .lembar-cetak dibungkus .lembar-cetak-scroll supaya di layar HP
        bisa di-swipe kiri/kanan seperti pratinjau PDF, sementara
        min-w-[800px] menjaga lebar dokumennya tidak diperas. Style
        @media print di bawah TIDAK disentuh, jadi hasil cetak/simpan PDF
        tetap identik seperti sebelumnya.
      */}
      <style>{`
        .lembar-cetak.print-only {
          position: static !important;
          top: auto !important;
          left: auto !important;
          right: auto !important;
          margin-left: auto !important;
          margin-right: auto !important;
        }

        @media screen {
          .lembar-cetak.print-only {
            display: block !important;
          }
        }

        @media screen and (max-width: 860px) {
          .lembar-cetak-scroll {
            overflow-x: auto;
            -webkit-overflow-scrolling: touch;
            padding: 0 8px 12px;
          }
          .lembar-cetak.print-only {
            flex: 0 0 auto;
            margin-left: 0 !important;
            margin-right: 0 !important;
          }
        }

        @media print {
          .no-print { display: none !important; }
          .lembar-cetak-scroll { overflow: visible !important; padding: 0 !important; }
          .lembar-cetak { box-shadow: none !important; margin: 0 !important; }
          .lembar-cetak + .lembar-cetak,
          .lembar-cetak-scroll + .lembar-cetak-scroll { page-break-before: always; }
          body { background: white; }
        }

        @page {
          size: A4;
          margin: 14mm;
        }
      `}</style>

      <div className="no-print sticky top-0 z-10 -mx-4 px-4 py-3 bg-ink-950/5 backdrop-blur sm:static sm:mx-0 sm:px-0 sm:py-0 sm:bg-transparent max-w-[800px] sm:mx-auto mb-4 flex justify-center sm:justify-end">
        <button className="btn-primary" onClick={() => window.print()}>
          <Printer size={16} /> Cetak / Simpan PDF
        </button>
      </div>

      {/* ===================== HALAMAN 1: SAMPUL ===================== */}
      <div className="lembar-cetak-scroll">
        <div className="lembar-cetak print-only max-w-[800px] min-w-[800px] sm:min-w-0 mx-auto bg-white shadow-lg p-10 text-sm text-ink-950 flex flex-col items-center min-h-[1000px]">
          <div className="w-28 h-28 mt-10 mb-4 mx-auto flex items-center justify-center">
            {logoUrl && <img src={logoUrl} alt="Logo sekolah" className="w-full h-full object-contain" />}
          </div>
          <h1 className="font-display text-2xl font-bold text-center uppercase leading-snug">
            Rapor Peserta Didik
            <br />
            Sekolah Dasar
            <br />
            ( S D )
          </h1>

          <div className="mt-24 w-full max-w-md text-center mx-auto">
            <p className="text-ink-700/60 mb-1">Nama Peserta Didik :</p>
            <div className="border-2 border-ink-950 rounded px-4 py-2 font-bold text-lg uppercase text-center">
              {siswa.nama_lengkap}
            </div>

            <p className="text-ink-700/60 mt-6 mb-1">Nomor Induk Siswa</p>
            <div className="border-2 border-ink-950 rounded px-4 py-2 font-medium text-center">
              {siswa.nis || '\u00A0'}
            </div>
          </div>

          <div className="mt-auto pt-16 text-center">
            <p className="font-display font-bold uppercase text-sm">Kementerian Pendidikan dan Kebudayaan</p>
            <p className="font-display font-bold uppercase text-sm">Republik Indonesia</p>
          </div>
        </div>
      </div>

      {/* ===================== HALAMAN 2: IDENTITAS ===================== */}
      <div className="lembar-cetak-scroll mt-8 print:mt-0">
        <div className="lembar-cetak print-only max-w-[800px] min-w-[800px] sm:min-w-0 mx-auto bg-white shadow-lg p-10 text-sm text-ink-950">
          <h2 className="text-center font-display font-bold text-base uppercase mb-4">
            Identitas Sekolah
          </h2>
          <div className="grid grid-cols-[180px_10px_1fr] gap-y-1 mb-8">
            <span className="text-ink-700/70">Nama Sekolah</span><span>:</span><span className="font-medium">{sekolah?.nama_sekolah || '-'}</span>
            <span className="text-ink-700/70">NPSN</span><span>:</span><span className="font-medium">{sekolah?.npsn || '-'}</span>
            <span className="text-ink-700/70">Alamat Sekolah</span><span>:</span><span className="font-medium">{sekolah?.alamat || '-'}</span>
            <span className="text-ink-700/70">Kelurahan/Desa</span><span>:</span><span className="font-medium">{sekolah?.kelurahan_desa || '-'}</span>
            <span className="text-ink-700/70">Kecamatan</span><span>:</span><span className="font-medium">{sekolah?.kecamatan || '-'}</span>
            <span className="text-ink-700/70">Kota / Kabupaten</span><span>:</span><span className="font-medium">{sekolah?.kabupaten || '-'}</span>
            <span className="text-ink-700/70">Provinsi</span><span>:</span><span className="font-medium">{sekolah?.provinsi || '-'}</span>
            <span className="text-ink-700/70">Kode Pos</span><span>:</span><span className="font-medium">{sekolah?.kode_pos || '-'}</span>
            <span className="text-ink-700/70">No Telpon</span><span>:</span><span className="font-medium">{sekolah?.telepon || '-'}</span>
            <span className="text-ink-700/70">Website</span><span>:</span><span className="font-medium">{sekolah?.website || '-'}</span>
            <span className="text-ink-700/70">E-mail</span><span>:</span><span className="font-medium">{sekolah?.email || '-'}</span>
          </div>

          <h2 className="text-center font-display font-bold text-base uppercase mb-4">
            Identitas Peserta Didik
          </h2>
          <div className="grid grid-cols-[190px_10px_1fr] gap-y-1 mb-2">
            <span className="text-ink-700/70">1. Nama Peserta Didik</span><span>:</span><span className="font-medium">{siswa.nama_lengkap}</span>
            <span className="text-ink-700/70">2. Nomor Induk Siswa</span><span>:</span><span className="font-medium">{siswa.nis || '-'}</span>
            <span className="text-ink-700/70">3. N I S N</span><span>:</span><span className="font-medium">{siswa.nisn || '-'}</span>
            <span className="text-ink-700/70">4. Tempat, Tanggal Lahir</span><span>:</span>
            <span className="font-medium">
              {[siswa.tempat_lahir, formatTanggalLahir(siswa.tanggal_lahir)].filter(Boolean).join(', ') || '-'}
            </span>
            <span className="text-ink-700/70">5. Jenis Kelamin</span><span>:</span>
            <span className="font-medium">{siswa.jenis_kelamin === 'L' ? 'Laki-laki' : siswa.jenis_kelamin === 'P' ? 'Perempuan' : '-'}</span>
            <span className="text-ink-700/70">6. Agama</span><span>:</span><span className="font-medium">{siswa.agama || '-'}</span>
            <span className="text-ink-700/70">7. Pendidikan Sebelumnya</span><span>:</span><span className="font-medium">{siswa.pendidikan_sebelumnya || '-'}</span>
            <span className="text-ink-700/70">8. Alamat Peserta Didik</span><span>:</span><span className="font-medium">{siswa.alamat || siswa.alamat_tinggal || '-'}</span>
          </div>

          <div className="grid grid-cols-[190px_10px_1fr] gap-y-1 mt-2">
            <span className="text-ink-700/70">9. Nama Orang Tua</span><span></span><span></span>
            <span className="text-ink-700/70 pl-4">1) Ayah</span><span>:</span><span className="font-medium">{siswa.nama_ayah || siswa.nama_orang_tua || '-'}</span>
            <span className="text-ink-700/70 pl-4">2) Ibu</span><span>:</span><span className="font-medium">{siswa.nama_ibu || '-'}</span>

            <span className="text-ink-700/70">10. Pendidikan Orang Tua</span><span></span><span></span>
            <span className="text-ink-700/70 pl-4">1) Ayah</span><span>:</span><span className="font-medium">{siswa.pendidikan_ayah || '-'}</span>
            <span className="text-ink-700/70 pl-4">2) Ibu</span><span>:</span><span className="font-medium">{siswa.pendidikan_ibu || '-'}</span>

            <span className="text-ink-700/70">11. Pekerjaan Orang Tua</span><span></span><span></span>
            <span className="text-ink-700/70 pl-4">1) Ayah</span><span>:</span><span className="font-medium">{siswa.pekerjaan_ayah || '-'}</span>
            <span className="text-ink-700/70 pl-4">2) Ibu</span><span>:</span><span className="font-medium">{siswa.pekerjaan_ibu || '-'}</span>

            <span className="text-ink-700/70">12. Alamat Orang Tua</span><span></span><span></span>
            <span className="text-ink-700/70 pl-4">1) Jalan</span><span>:</span><span className="font-medium">{siswa.alamat || '-'}</span>
            <span className="text-ink-700/70 pl-4">2) Kelurahan/Desa</span><span>:</span><span className="font-medium">{siswa.ortu_kelurahan_desa || '-'}</span>
            <span className="text-ink-700/70 pl-4">3) Kecamatan</span><span>:</span><span className="font-medium">{siswa.ortu_kecamatan || '-'}</span>
            <span className="text-ink-700/70 pl-4">4) Kabupaten/Kota</span><span>:</span><span className="font-medium">{siswa.ortu_kabupaten_kota || '-'}</span>
            <span className="text-ink-700/70 pl-4">5) Provinsi</span><span>:</span><span className="font-medium">{siswa.ortu_provinsi || '-'}</span>

            <span className="text-ink-700/70">13. Wali Peserta Didik</span><span></span><span></span>
            <span className="text-ink-700/70 pl-4">1) Nama</span><span>:</span><span className="font-medium">{siswa.nama_wali || '-'}</span>
            <span className="text-ink-700/70 pl-4">2) Pekerjaan</span><span>:</span><span className="font-medium">{siswa.pekerjaan_wali || '-'}</span>
            <span className="text-ink-700/70 pl-4">3) Alamat</span><span>:</span><span className="font-medium">{siswa.alamat_wali || '-'}</span>
          </div>

          <div className="flex justify-between items-end mt-12">
            <div className="w-24 h-32 border-2 border-ink-950 shrink-0 flex items-center justify-center overflow-hidden">
              {fotoSiswaUrl ? (
                <img src={fotoSiswaUrl} alt="Pas foto" className="w-full h-full object-cover" />
              ) : (
                <span className="text-[10px] text-center text-ink-700/50 px-1">Pas Foto<br />Ukuran<br />3 X 4</span>
              )}
            </div>
            <div className="text-center">
              <p>
                {sekolah?.tempat_ttd || '.......................'},{' '}
                {new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}
              </p>
              <p className="mb-1 font-semibold">Kepala Sekolah</p>
              <div className="h-16" />
              <p className="font-semibold border-t border-ink-950/40 pt-1 inline-block px-6">
                {sekolah?.kepala_sekolah || '(.......................................)'}
              </p>
              {sekolah?.nip_kepala_sekolah && (
                <p className="text-xs text-ink-700/60">NIP. {sekolah.nip_kepala_sekolah}</p>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ===================== HALAMAN 3+: LEMBAR HASIL BELAJAR ===================== */}
      <div className="lembar-cetak-scroll mt-8 print:mt-0">
        <div className="lembar-cetak print-only max-w-[800px] min-w-[800px] sm:min-w-0 mx-auto bg-white shadow-lg p-10 text-sm text-ink-950">
          <div className="flex flex-col items-center gap-2 mb-1.5">
            <div className="w-20 h-20 shrink-0 mx-auto flex items-center justify-center">
              {logoUrl && <img src={logoUrl} alt="Logo sekolah" className="w-full h-full object-contain" />}
            </div>
            <div className="text-center">
              {sekolah?.kabupaten && (
                <p className="font-display font-bold uppercase text-sm tracking-wide">{sekolah.kabupaten}</p>
              )}
              {sekolah?.dinas_pendidikan && (
                <p className="font-display font-bold uppercase text-sm tracking-wide">{sekolah.dinas_pendidikan}</p>
              )}
              <h1 className="font-display text-2xl font-bold uppercase">{sekolah?.nama_sekolah || 'Nama Sekolah'}</h1>
              {sekolah?.kecamatan && (
                <p className="font-display font-bold uppercase text-xs tracking-wide">{sekolah.kecamatan}</p>
              )}
            </div>
          </div>
          <div className="border-t-4 border-double border-ink-950 mb-1" />
          <div className="border-t border-ink-950 mb-4" />
          {(sekolah?.npsn || sekolah?.alamat || sekolah?.telepon || sekolah?.email) && (
            <p className="text-center text-xs text-ink-700/60 mb-4">
              {[
                sekolah?.npsn && `NPSN: ${sekolah.npsn}`,
                sekolah?.alamat,
                [sekolah?.telepon, sekolah?.email].filter(Boolean).join(' · '),
              ]
                .filter(Boolean)
                .join(' — ')}
            </p>
          )}

          <div className="text-center mb-6 border-b border-ink-950/20 pb-4">
            <h1 className="font-display text-xl font-semibold">LAPORAN HASIL BELAJAR SISWA</h1>
            <p className="text-ink-700/60">Semester {semester} · Tahun Ajaran {tahunAjaran}</p>
          </div>

          <div className="grid grid-cols-2 gap-x-8 gap-y-1 mb-6">
            <p><span className="text-ink-700/60">Nama Siswa</span> : {siswa.nama_lengkap}</p>
            <p><span className="text-ink-700/60">Kelas</span> : {siswa.kelas?.nama_kelas || '-'}</p>
            <p><span className="text-ink-700/60">NIS</span> : {siswa.nis || '-'}</p>
            <p><span className="text-ink-700/60">NISN</span> : {siswa.nisn || '-'}</p>
          </div>

          <h2 className="font-display font-semibold mb-2">A. Nilai &amp; Deskripsi Capaian</h2>
          <table className="w-full border-collapse mb-6 text-[13px]">
            <thead>
              <tr>
                <th rowSpan={2} className="text-left py-1.5 pr-2 w-[4%] align-bottom border-b border-ink-950/20">No</th>
                <th rowSpan={2} className="text-left py-1.5 pr-2 w-[15%] align-bottom border-b border-ink-950/20">Mata Pelajaran</th>
                <th colSpan={3} className="text-center py-1 border-b border-ink-950/20">Pengetahuan</th>
                <th colSpan={3} className="text-center py-1 border-b border-ink-950/20 border-l-2 border-ink-950/30">Keterampilan</th>
              </tr>
              <tr className="border-b border-ink-950/20">
                <th className="text-center py-1.5 pr-2 w-[6%]">Nilai</th>
                <th className="text-center py-1.5 pr-2 w-[7%]">Predikat</th>
                <th className="text-left py-1.5 pr-2 w-[26%]">Deskripsi Capaian</th>
                <th className="text-center py-1.5 pr-2 w-[6%] border-l-2 border-ink-950/30">Nilai</th>
                <th className="text-center py-1.5 pr-2 w-[7%]">Predikat</th>
                <th className="text-left py-1.5">Deskripsi Capaian</th>
              </tr>
            </thead>
            <tbody>
              {barisMapel.map((b, i) => (
                <tr key={b.mapel} className="border-b border-ink-950/10 align-top">
                  <td className="py-1.5 pr-2">{i + 1}</td>
                  <td className="py-1.5 pr-2 font-medium">{b.mapel}</td>
                  <td className="py-1.5 pr-2 text-center">
                    {b.pengetahuan.nilai ?? '-'}
                    {b.pengetahuan.manual && <sup>*</sup>}
                  </td>
                  <td className="py-1.5 pr-2 text-center">{b.pengetahuan.predikat || '-'}</td>
                  <td className="py-1.5 pr-2">{b.pengetahuan.deskripsi || '-'}</td>
                  <td className="py-1.5 pr-2 text-center border-l-2 border-ink-950/30">
                    {b.keterampilan.nilai ?? '-'}
                    {b.keterampilan.manual && <sup>*</sup>}
                  </td>
                  <td className="py-1.5 pr-2 text-center">{b.keterampilan.predikat || '-'}</td>
                  <td className="py-1.5">{b.keterampilan.deskripsi || '-'}</td>
                </tr>
              ))}
              {barisMapel.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-3 text-center text-ink-700/50">Belum ada data.</td>
                </tr>
              )}
            </tbody>
          </table>
          <p className="text-xs text-ink-700/40 -mt-4 mb-6">
            Nilai Akhir = Tugas 20% + UTS 30% + UAS 50% (UH tidak ikut dihitung). Kalau salah satu komponen belum diisi, bobot sisanya otomatis dinormalisasi. Tanda <sup>*</sup> menunjukkan nilai yang sudah difinalisasi manual oleh wali kelas.
          </p>

          <h2 className="font-display font-semibold mb-2">B. Profil Pelajar Pancasila (P5)</h2>
          <table className="w-full border-collapse mb-6 text-sm">
            <thead>
              <tr className="border-b border-ink-950/20">
                <th className="text-left py-1.5 pr-2 w-[20%]">Tema</th>
                <th className="text-left py-1.5 pr-2 w-[20%]">Dimensi</th>
                <th className="text-left py-1.5 pr-2 w-[25%]">Sub-elemen</th>
                <th className="text-left py-1.5">Capaian</th>
              </tr>
            </thead>
            <tbody>
              {p5List.map((p, i) => (
                <tr key={i} className="border-b border-ink-950/10 align-top">
                  <td className="py-1.5 pr-2">{p.tema}</td>
                  <td className="py-1.5 pr-2">{p.dimensi}</td>
                  <td className="py-1.5 pr-2">{p.sub_elemen}</td>
                  <td className="py-1.5">{p.capaian}</td>
                </tr>
              ))}
              {p5List.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-3 text-center text-ink-700/50">Belum ada data P5.</td>
                </tr>
              )}
            </tbody>
          </table>

          <h2 className="font-display font-semibold mb-2">C. Ekstrakurikuler</h2>
          <table className="w-full border-collapse mb-6 text-sm">
            <thead>
              <tr className="border-b border-ink-950/20">
                <th className="text-left py-1.5 pr-2 w-[35%]">Kegiatan</th>
                <th className="text-left py-1.5 pr-2 w-[20%]">Predikat</th>
                <th className="text-left py-1.5">Keterangan</th>
              </tr>
            </thead>
            <tbody>
              {ekskulList.map((e, i) => (
                <tr key={i} className="border-b border-ink-950/10 align-top">
                  <td className="py-1.5 pr-2">{e.nama_ekstrakurikuler}</td>
                  <td className="py-1.5 pr-2">{e.predikat}</td>
                  <td className="py-1.5">{e.keterangan || '-'}</td>
                </tr>
              ))}
              {ekskulList.length === 0 && (
                <tr>
                  <td colSpan={3} className="py-3 text-center text-ink-700/50">Belum ada data ekstrakurikuler.</td>
                </tr>
              )}
            </tbody>
          </table>

          <h2 className="font-display font-semibold mb-2">D. Kehadiran</h2>
          <div className="grid grid-cols-4 gap-3 mb-6 text-center">
            <div><p className="text-lg font-semibold">{presensi.hadir}</p><p className="text-xs text-ink-700/60">Hadir</p></div>
            <div><p className="text-lg font-semibold">{presensi.izin}</p><p className="text-xs text-ink-700/60">Izin</p></div>
            <div><p className="text-lg font-semibold">{presensi.sakit}</p><p className="text-xs text-ink-700/60">Sakit</p></div>
            <div><p className="text-lg font-semibold">{presensi.alpa}</p><p className="text-xs text-ink-700/60">Alpa</p></div>
          </div>

          <h2 className="font-display font-semibold mb-2">E. Kondisi & Catatan Wali Kelas</h2>
          <div className="grid grid-cols-2 gap-x-8 gap-y-1 mb-2 text-sm">
            <p><span className="text-ink-700/60">Tinggi Badan</span> : {catatan?.tinggi_badan || '-'} cm</p>
            <p><span className="text-ink-700/60">Berat Badan</span> : {catatan?.berat_badan || '-'} kg</p>
            <p className="col-span-2"><span className="text-ink-700/60">Kondisi Kesehatan</span> : {catatan?.kondisi_kesehatan || '-'}</p>
          </div>
          <p className="mb-4 leading-relaxed">{catatan?.catatan || 'Belum ada catatan dari wali kelas.'}</p>

          {/* BARU — F. Prestasi & Peringkat Kelas */}
          <h2 className="font-display font-semibold mb-2 mt-6">F. Prestasi &amp; Peringkat Kelas</h2>
          {peringkat ? (
            <>
              <div className="grid grid-cols-3 gap-3 mb-2 text-center">
                <div className="border border-ink-950/20 rounded py-2">
                  <p className="text-lg font-semibold">{peringkat.rata.toFixed(2)}</p>
                  <p className="text-xs text-ink-700/60">Rata-rata Nilai</p>
                </div>
                <div className="border border-ink-950/20 rounded py-2">
                  <p className="text-lg font-semibold">
                    {peringkat.rank} <span className="text-sm font-normal">dari {peringkat.total} siswa</span>
                  </p>
                  <p className="text-xs text-ink-700/60">Peringkat Kelas</p>
                </div>
                <div className="border border-ink-950/20 rounded py-2">
                  <p className="text-lg font-semibold">
                    {peringkat.rank <= 3 ? `Juara ${peringkat.rank} Kelas` : '-'}
                  </p>
                  <p className="text-xs text-ink-700/60">Prestasi</p>
                </div>
              </div>
              <p className="text-xs text-ink-700/40 mb-4">
                Peringkat dihitung dari rata-rata seluruh Nilai Akhir (Pengetahuan &amp; Keterampilan, semua mata pelajaran) siswa aktif di kelas yang sama pada semester ini. Nilai yang sama mendapat peringkat yang sama.
              </p>
            </>
          ) : (
            <p className="mb-4 text-ink-700/50">Peringkat kelas belum tersedia.</p>
          )}

          <div className="mb-8">
            <span className="text-ink-700/60">Keputusan</span> :{' '}
            <span className="font-semibold">{catatan?.keputusan || 'Belum ditentukan'}</span>
          </div>

          <div className="grid grid-cols-3 gap-6 mt-10 text-center text-sm">
            <div>
              <p>Orang Tua/Wali</p>
              <div className="h-16" />
              <p className="font-semibold border-t border-ink-950/40 pt-1">
                {siswa?.nama_orang_tua || '(.......................................)'}
              </p>
            </div>
            <div>
              <p>Wali Kelas</p>
              <div className="h-12" />
              <p className="font-semibold border-t border-ink-950/40 pt-1">
                {siswa?.kelas?.wali_kelas?.nama_lengkap || '(.......................................)'}
              </p>
              {siswa?.kelas?.wali_kelas?.nip && (
                <p className="text-xs text-ink-700/60">NIP. {siswa.kelas.wali_kelas.nip}</p>
              )}
            </div>
            <div>
              <p>Mengetahui,<br />Kepala Sekolah</p>
              <div className="h-12" />
              <p className="font-semibold border-t border-ink-950/40 pt-1">
                {sekolah?.kepala_sekolah || '(.......................................)'}
              </p>
              {sekolah?.nip_kepala_sekolah && (
                <p className="text-xs text-ink-700/60">NIP. {sekolah.nip_kepala_sekolah}</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
