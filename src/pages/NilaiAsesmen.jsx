// src/pages/NilaiAsesmen.jsx
//
// Laman KHUSUS untuk mengisi & mengimpor nilai akhir 9 mapel (sumber data
// ijazah) — dipisah dari halaman Ijazah.jsx supaya format cetak di halaman
// Ijazah TIDAK terpengaruh sama sekali.
//
// Data disimpan ke tabel `nilai_ijazah` (siswa_id, tahun_pelajaran, +9 kolom
// mapel) — tabel yang SAMA PERSIS dipakai halaman Ijazah.jsx untuk mencetak
// rekap. Jadi begitu nilai diisi/diimpor di sini, halaman Ijazah otomatis
// "menarik" data terbaru tanpa perlu ada perubahan kode di Ijazah.jsx.
//
// Catatan perubahan:
// - Halaman ini KHUSUS kelas 6, jadi dropdown pilihan kelas dihapus dan
//   diganti label statis. Kelas 6 tetap dicari otomatis dari tabel `kelas`.
// - Nama siswa ditampilkan dalam format Title Case (huruf awal tiap kata
//   kapital) via formatNama(), supaya tampilan konsisten walau data di
//   database tersimpan ALL CAPS atau format campuran.
// - AKSES TERBATAS: laman hanya tampil untuk (1) admin, dan (2) guru yang
//   menjadi wali kelas tingkat 6 / 9. Selain itu dialihkan ke /dashboard.
//   Pengecekan memakai pola yang sama dengan Rapor.jsx: supabase.auth.getUser()
//   -> tabel `profil` (id = auth.uid, role, guru_id) -> kelas.wali_kelas_id.
//   Admin memuat kelas VI/6; guru memuat kelasnya sendiri.
//   Catatan: ini hanya pembatas tampilan — amankan juga tabel `nilai_ijazah`
//   lewat RLS di Supabase.
//
// BARU — ISI OTOMATIS DARI RAPOR SEMESTER 1 (Ganjil):
//   Saat halaman dibuka (dan saat Tahun Pelajaran / Kompetensi diganti), nilai
//   Semester 1 kelas ini dibaca dari data rapor lalu dimasukkan ke kolom 9
//   mapel yang MASIH KOSONG. Sel yang terisi otomatis ditandai kuning dan
//   BELUM tersimpan sampai tombol "Simpan Nilai" ditekan. Sel yang sudah
//   punya nilai tersimpan di `nilai_ijazah` tidak pernah ditimpa oleh isi
//   otomatis; untuk menimpa semuanya pakai tombol "Tarik Ulang Sem. 1".
//
//   Sumber & aturan baca (sama dengan RaporCetak.jsx / RaporKumer.jsx):
//   - Semester = 'Ganjil'; tahun_ajaran = Tahun Pelajaran di halaman ini
//     (kelas 6 semester 1 jatuh di tahun ajaran yang sama dengan tahun
//     kelulusan, mis. 2026/2027).
//   - Per siswa & mapel: capaian_mapel.nilai_akhir (jenis = kompetensi
//     terpilih) kalau ada; kalau tidak, dihitung dari tabel `nilai`
//     dengan bobot Tugas 20% + UTS 30% + UAS 50% (komponen kosong dilewati,
//     bobot sisanya dinormalisasi).
//   - Nama mapel di rapor dicocokkan ke 9 kolom ijazah lewat
//     kanonikkanOpsiMapel() (alias nama). Mapel IPAS gabungan mengisi
//     kolom IPA dan IPS sekaligus. Nama mapel yang tidak dikenali dilewati
//     dan jumlahnya diberitahukan di pesan info.
import { useEffect, useMemo, useState } from "react";
import { Navigate } from "react-router-dom";
import { supabase } from "../lib/supabaseClient";
import Layout from "../components/Layout";
import ImporNilaiAsesmenModal from "../components/ImporNilaiAsesmenModal";
import DetailNilaiSiswaModal from "../components/DetailNilaiSiswaModal";
import { MAPEL_IJAZAH, jumlahNilai, rataRataNilai } from "../components/IjazahPrintTemplate";
import { kanonikkanOpsiMapel, TOKEN_IPAS_GABUNGAN } from "../utils/mapelIjazahAlias";
import { Loader2, Save, FileSpreadsheet, FileEdit, RefreshCw } from "lucide-react";

// Tingkat kelas yang boleh mengakses (Romawi maupun angka diterima).
const TINGKAT_BOLEH = ["VI", "6", "IX", "9"];
const normTingkat = (t) => String(t ?? "").trim().toUpperCase();

// Role yang dianggap admin (akses penuh ke laman ini).
const ROLE_ADMIN = ["admin", "admin_utama", "superadmin", "kepala_sekolah"];

// Semester 1 = 'Ganjil' (sesuai nilai yang dipakai RaporKumer / Rapor).
const SEMESTER_1 = "Ganjil";
const KOMPETENSI_OPTS = ["Pengetahuan", "Keterampilan"];

// Bobot Nilai Akhir — HARUS sama dengan Rapor.jsx / RaporKumer.jsx / RaporCetak.jsx.
const BOBOT_JENIS_NILAI = { Tugas: 0.2, UTS: 0.3, UAS: 0.5 };

function nilaiAkhirTertimbang(perJenis) {
  let totalNilaiBerbobot = 0;
  let totalBobotTerpakai = 0;
  for (const [jenis, bobot] of Object.entries(BOBOT_JENIS_NILAI)) {
    const arr = perJenis[jenis];
    if (arr && arr.length > 0) {
      const rataJenis = arr.reduce((a, b) => a + b, 0) / arr.length;
      totalNilaiBerbobot += rataJenis * bobot;
      totalBobotTerpakai += bobot;
    }
  }
  if (totalBobotTerpakai === 0) return null;
  return totalNilaiBerbobot / totalBobotTerpakai;
}

// Ambil SEMUA baris dengan paginasi 1000 baris (batas default Supabase).
// `buat` = fungsi yang mengembalikan query baru tiap dipanggil.
// Mengembalikan null kalau ada galat.
async function ambilSemuaBaris(buat) {
  const hasil = [];
  for (let dari = 0; ; dari += 1000) {
    const { data, error } = await buat().order("id").range(dari, dari + 999);
    if (error) return null;
    hasil.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return hasil;
}

// Baca nilai rapor Semester 1 untuk daftar siswa.
// Hasil: { hasil: { [siswaId]: { [keyMapelIjazah]: angka } }, tidakDikenal: [nama mapel] }
// Melempar Error kalau pembacaan data gagal.
async function bacaNilaiRaporSemester1(siswaIds, tahunAjaran, kompetensi) {
  if (siswaIds.length === 0) return { hasil: {}, tidakDikenal: [] };

  const [capaian, nilai] = await Promise.all([
    ambilSemuaBaris(() =>
      supabase
        .from("capaian_mapel")
        .select("siswa_id, mata_pelajaran, nilai_akhir")
        .eq("jenis", kompetensi)
        .eq("semester", SEMESTER_1)
        .eq("tahun_ajaran", tahunAjaran)
        .in("siswa_id", siswaIds)
    ),
    ambilSemuaBaris(() =>
      supabase
        .from("nilai")
        .select("siswa_id, mata_pelajaran, jenis, nilai")
        .eq("kompetensi", kompetensi)
        .eq("semester", SEMESTER_1)
        .eq("tahun_ajaran", tahunAjaran)
        .in("siswa_id", siswaIds)
    ),
  ]);
  if (capaian === null || nilai === null) {
    throw new Error("Gagal membaca nilai rapor Semester 1.");
  }

  // Nama mapel rapor -> daftar key kolom ijazah ([] kalau tidak dikenali)
  const cacheKunci = {};
  const tidakDikenal = new Set();
  function kunciMapel(nama) {
    if (cacheKunci[nama] !== undefined) return cacheKunci[nama];
    const { opsi } = kanonikkanOpsiMapel([nama]);
    const v = opsi[0]?.value ?? null;
    let daftar = [];
    if (v === TOKEN_IPAS_GABUNGAN) daftar = ["ipa", "ips"];
    else if (v) daftar = [v];
    if (daftar.length === 0) tidakDikenal.add(nama);
    cacheKunci[nama] = daftar;
    return daftar;
  }

  // 1) Nilai manual/final dari capaian_mapel (prioritas)
  const manual = {}; // `${siswaId}|${key}` -> angka
  for (const c of capaian) {
    if (c.nilai_akhir === null || c.nilai_akhir === undefined) continue;
    const angka = Number(c.nilai_akhir);
    if (isNaN(angka)) continue;
    for (const key of kunciMapel(c.mata_pelajaran)) manual[`${c.siswa_id}|${key}`] = angka;
  }

  // 2) Nilai mentah dari tabel `nilai` -> hitung tertimbang (cadangan)
  const mentah = {}; // `${siswaId}|${key}` -> { Tugas:[], UTS:[], UAS:[] }
  for (const n of nilai) {
    if (!["Tugas", "UTS", "UAS"].includes(n.jenis)) continue; // UH tidak ikut dihitung
    const angka = Number(n.nilai);
    if (isNaN(angka)) continue;
    for (const key of kunciMapel(n.mata_pelajaran)) {
      const kunci = `${n.siswa_id}|${key}`;
      if (!mentah[kunci]) mentah[kunci] = { Tugas: [], UTS: [], UAS: [] };
      mentah[kunci][n.jenis].push(angka);
    }
  }

  // 3) Gabungkan: manual dulu, kalau kosong pakai hitungan otomatis
  const hasil = {};
  const semuaKunci = new Set([...Object.keys(manual), ...Object.keys(mentah)]);
  for (const kunci of semuaKunci) {
    const [siswaId, key] = kunci.split("|");
    let akhir = manual[kunci];
    if (akhir === undefined) {
      const otomatis = nilaiAkhirTertimbang(mentah[kunci]);
      if (otomatis === null) continue;
      akhir = Math.round(otomatis * 100) / 100;
    }
    if (!hasil[siswaId]) hasil[siswaId] = {};
    hasil[siswaId][key] = akhir;
  }

  return { hasil, tidakDikenal: [...tidakDikenal] };
}

// Tahun pelajaran default: kalau sekarang Juli-Des, "thn/thn+1"; kalau Jan-Jun, "thn-1/thn".
function tahunPelajaranDefault() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  return m >= 7 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
}

// Merapikan nama siswa ke Title Case (mis. "AMELI DJERFUY" -> "Ameli Djerfuy",
// "Jesayas Komal" tetap "Jesayas Komal"). Hanya untuk tampilan — tidak
// mengubah data asli di database.
function formatNama(nama) {
  if (!nama) return "-";
  return nama
    .toLowerCase()
    .split(" ")
    .filter(Boolean)
    .map((kata) => kata.charAt(0).toUpperCase() + kata.slice(1))
    .join(" ");
}

export default function NilaiAsesmen() {
  const [aksesBoleh, setAksesBoleh] = useState(null); // null = masih dicek
  const [tahunPelajaran, setTahunPelajaran] = useState(tahunPelajaranDefault());
  const [kompetensi, setKompetensi] = useState("Pengetahuan"); // sumber nilai rapor Sem. 1
  const [kelasAktif, setKelasAktif] = useState(null); // kelas 6/9 sesuai hak akses
  const [siswaList, setSiswaList] = useState([]);
  const [nilaiMap, setNilaiMap] = useState({}); // siswa_id -> {pend_agama: .., ...}
  const [sekolah, setSekolah] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [detailSiswa, setDetailSiswa] = useState(null); // siswa yang lagi dibuka di modal Detail & Cetak
  const [autoIsi, setAutoIsi] = useState(new Set()); // sel terisi otomatis: `${siswaId}|${key}`
  const [infoTarik, setInfoTarik] = useState(null); // { tipe: 'ok' | 'galat', teks }
  const [menarik, setMenarik] = useState(false);

  // Cek hak akses + tentukan kelas yang dimuat (sekali saat halaman dibuka).
  useEffect(() => {
    cekAksesDanMuatKelas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (aksesBoleh && kelasAktif) loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tahunPelajaran, kompetensi, kelasAktif, aksesBoleh]);

  async function cekAksesDanMuatKelas() {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      setAksesBoleh(false);
      setLoading(false);
      return;
    }

    const { data: profilData, error: profilError } = await supabase
      .from("profil")
      .select("guru_id, role")
      .eq("id", user.id)
      .maybeSingle();
    if (profilError) {
      console.error(profilError);
      setAksesBoleh(false);
      setLoading(false);
      return;
    }

    const { data: kelas } = await supabase.from("kelas").select("*").order("nama_kelas");
    const semua = kelas || [];
    const kelasBoleh = semua.filter((k) => TINGKAT_BOLEH.includes(normTingkat(k.tingkat)));

    // Admin: cari kelas VI/6 dulu, fallback ke kelas 6/9 lain, lalu kelas pertama.
    if (ROLE_ADMIN.includes(profilData?.role)) {
      const kelas6 = semua.find((k) => ["VI", "6"].includes(normTingkat(k.tingkat)));
      setKelasAktif(kelas6 || kelasBoleh[0] || semua[0] || null);
      setAksesBoleh(true);
      return;
    }

    // Guru: hanya boleh jika wali kelas dari kelas tingkat 6/9.
    // kelas.wali_kelas_id menunjuk ke guru.id, yang sama dengan profil.guru_id.
    if (profilData?.role === "guru" && profilData?.guru_id) {
      const kelasSaya = kelasBoleh.find((k) => k.wali_kelas_id === profilData.guru_id);
      if (kelasSaya) {
        setKelasAktif(kelasSaya);
        setAksesBoleh(true);
        return;
      }
    }

    // Selain itu (guru non-wali kelas 6/9, orang tua, dll): tidak boleh.
    setAksesBoleh(false);
    setLoading(false);
  }

  // Masukkan nilai rapor Semester 1 ke `mapSekarang`.
  // timpa=false: hanya sel yang masih kosong (null/undefined) yang diisi.
  // timpa=true : semua sel yang punya nilai rapor ditimpa.
  // Mengembalikan { map, tanda, jumlah, tidakDikenal } — TIDAK menyimpan ke database.
  async function isiDariRapor(daftarSiswa, mapSekarang, timpa) {
    const { hasil, tidakDikenal } = await bacaNilaiRaporSemester1(
      daftarSiswa.map((s) => s.id),
      tahunPelajaran,
      kompetensi
    );
    const map = { ...mapSekarang };
    const tanda = new Set();
    for (const s of daftarSiswa) {
      const dariRapor = hasil[s.id];
      if (!dariRapor) continue;
      for (const [key, nilai] of Object.entries(dariRapor)) {
        const sudahAda = map[s.id]?.[key] !== null && map[s.id]?.[key] !== undefined;
        if (sudahAda && !timpa) continue;
        map[s.id] = { ...(map[s.id] || {}), [key]: nilai };
        tanda.add(`${s.id}|${key}`);
      }
    }
    return { map, tanda, jumlah: tanda.size, tidakDikenal };
  }

  function pesanTarik(jumlah, tidakDikenal, awalan) {
    const bagian = [];
    if (jumlah > 0) {
      bagian.push(
        `${awalan}${jumlah} nilai terisi otomatis dari rapor Semester 1 (${kompetensi}, ${tahunPelajaran}) — ditandai kuning. Klik "Simpan Nilai" untuk menyimpan.`
      );
    } else {
      bagian.push(
        `Tidak ada nilai Semester 1 (${kompetensi}, ${tahunPelajaran}) yang bisa diisi — belum ada nilai rapor, atau semua kolom sudah terisi.`
      );
    }
    if (tidakDikenal.length > 0) {
      bagian.push(`Mapel rapor tidak dikenali & dilewati: ${tidakDikenal.join(", ")}.`);
    }
    return bagian.join(" ");
  }

  async function loadAll() {
    setLoading(true);
    setSaved(false);
    setInfoTarik(null);
    let siswaQuery = supabase
      .from("siswa")
      .select("*, kelas(tingkat)")
      .eq("status", "aktif")
      .order("nama_lengkap");
    if (kelasAktif?.id) siswaQuery = siswaQuery.eq("kelas_id", kelasAktif.id);

    const [{ data: siswa }, { data: nilai }, { data: profilSekolah }] = await Promise.all([
      siswaQuery,
      supabase.from("nilai_ijazah").select("*").eq("tahun_pelajaran", tahunPelajaran),
      supabase.from("profil_sekolah").select("*").eq("id", 1).maybeSingle(),
    ]);
    const daftarSiswa = siswa || [];
    setSiswaList(daftarSiswa);
    const map = {};
    (nilai || []).forEach((n) => {
      map[n.siswa_id] = n;
    });
    setSekolah(profilSekolah || null);

    // Isi otomatis dari rapor Semester 1 (hanya sel kosong). Kalau gagal,
    // halaman tetap tampil dengan nilai tersimpan saja.
    try {
      const { map: mapBaru, tanda, jumlah, tidakDikenal } = await isiDariRapor(daftarSiswa, map, false);
      setNilaiMap(mapBaru);
      setAutoIsi(tanda);
      if (jumlah > 0 || tidakDikenal.length > 0) {
        setInfoTarik({ tipe: "ok", teks: pesanTarik(jumlah, tidakDikenal, "") });
      }
    } catch (err) {
      console.error(err);
      setNilaiMap(map);
      setAutoIsi(new Set());
      setInfoTarik({ tipe: "galat", teks: "Isi otomatis dari rapor Semester 1 gagal: " + err.message });
    }
    setLoading(false);
  }

  // Tombol "Tarik Ulang Sem. 1": menimpa semua sel yang punya nilai rapor.
  async function tarikUlang() {
    if (
      !window.confirm(
        "Tarik ulang nilai Semester 1 dari rapor? Nilai di kolom yang punya data rapor akan DITIMPA (belum tersimpan sampai Anda menekan Simpan Nilai)."
      )
    ) {
      return;
    }
    setMenarik(true);
    setSaved(false);
    try {
      const { map, tanda, jumlah, tidakDikenal } = await isiDariRapor(siswaList, nilaiMap, true);
      setNilaiMap(map);
      setAutoIsi(tanda);
      setInfoTarik({ tipe: "ok", teks: pesanTarik(jumlah, tidakDikenal, "Tarik ulang: ") });
    } catch (err) {
      console.error(err);
      setInfoTarik({ tipe: "galat", teks: "Tarik ulang gagal: " + err.message });
    }
    setMenarik(false);
  }

  function ubahNilai(siswaId, key, value) {
    setSaved(false);
    // Sel yang diedit manual tidak lagi dianggap "terisi otomatis".
    setAutoIsi((prev) => {
      const kunci = `${siswaId}|${key}`;
      if (!prev.has(kunci)) return prev;
      const baru = new Set(prev);
      baru.delete(kunci);
      return baru;
    });
    setNilaiMap((prev) => ({
      ...prev,
      [siswaId]: { ...(prev[siswaId] || {}), [key]: value === "" ? null : Number(value) },
    }));
  }

  async function simpanSemua() {
    setSaving(true);
    const rows = siswaList.map((s) => ({
      siswa_id: s.id,
      tahun_pelajaran: tahunPelajaran,
      ...MAPEL_IJAZAH.reduce((acc, m) => {
        acc[m.key] = nilaiMap[s.id]?.[m.key] ?? null;
        return acc;
      }, {}),
    }));
    const { error } = await supabase
      .from("nilai_ijazah")
      .upsert(rows, { onConflict: "siswa_id,tahun_pelajaran" });
    setSaving(false);
    if (error) {
      alert("Gagal menyimpan nilai: " + error.message);
      return;
    }
    // loadAll() mereset `saved`, jadi tandai tersimpan SETELAH muat ulang selesai.
    await loadAll();
    setSaved(true);
    setInfoTarik(null);
  }

  const sekolahUntukCetak = useMemo(
    () =>
      sekolah
        ? {
            nama_sekolah: sekolah.nama_sekolah,
            npsn: sekolah.npsn,
            kabupaten: sekolah.kabupaten,
            provinsi: sekolah.provinsi,
            tempat_ttd: sekolah.tempat_ttd,
            kepala_sekolah: sekolah.kepala_sekolah,
            nip_kepala_sekolah: sekolah.nip_kepala_sekolah,
            ttd_url: sekolah.ttd_url,
          }
        : null,
    [sekolah]
  );

  // ===== Penjagaan akses (setelah semua hook) =====
  if (aksesBoleh === null) {
    return (
      <Layout title="Nilai Asesmen">
        <p>Memeriksa akses...</p>
      </Layout>
    );
  }
  if (!aksesBoleh) {
    return <Navigate to="/dashboard" replace />;
  }

  return (
    <Layout
      title="Nilai Asesmen"
      subtitle="Input manual atau impor dari Excel — nilai akhir 9 mapel di sini menjadi sumber data untuk halaman Ijazah"
      actions={
        <div className="flex gap-2">
          <ImporNilaiAsesmenModal
            siswaList={siswaList}
            tahunPelajaranDefault={tahunPelajaran}
            onSelesai={loadAll}
          />
          <button className="btn-primary" onClick={simpanSemua} disabled={saving || loading}>
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
            Simpan Nilai
          </button>
        </div>
      }
    >
      <div className="card p-4 mb-6 flex flex-wrap items-end gap-4">
        <div>
          <label className="block text-xs font-semibold text-ink-700/60 mb-1">Tahun Pelajaran</label>
          <input
            className="input-field w-40"
            value={tahunPelajaran}
            onChange={(e) => setTahunPelajaran(e.target.value)}
            placeholder="2025/2026"
          />
        </div>
        <div>
          <label className="block text-xs font-semibold text-ink-700/60 mb-1">Kelas</label>
          <div className="input-field w-48 flex items-center bg-ink-900/5 text-ink-700/80 cursor-default select-none">
            {kelasAktif ? `${kelasAktif.nama_kelas} (Tingkat ${kelasAktif.tingkat})` : "Kelas 6"}
          </div>
        </div>
        <div>
          <label className="block text-xs font-semibold text-ink-700/60 mb-1">Sumber Nilai Sem. 1</label>
          <select
            className="input-field w-44"
            value={kompetensi}
            onChange={(e) => setKompetensi(e.target.value)}
            disabled={loading || menarik}
          >
            {KOMPETENSI_OPTS.map((k) => (
              <option key={k} value={k}>
                Rapor {k}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className="btn-secondary text-sm whitespace-nowrap"
          onClick={tarikUlang}
          disabled={loading || menarik || siswaList.length === 0}
          title="Baca ulang nilai rapor Semester 1 dan timpa kolom yang punya data rapor"
        >
          {menarik ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          Tarik Ulang Sem. 1
        </button>
        <div className="text-sm text-ink-700/50 flex items-center gap-1.5">
          <FileSpreadsheet size={14} />
          {kelasAktif ? `${siswaList.length} siswa aktif di kelas ${kelasAktif.nama_kelas}` : ""}
        </div>
      </div>

      {infoTarik && (
        <div
          className={`mb-4 rounded-lg border px-3 py-2 text-sm ${
            infoTarik.tipe === "ok"
              ? "border-amber-200 bg-amber-50 text-amber-800"
              : "border-red-200 bg-red-50 text-red-800"
          }`}
        >
          {infoTarik.teks}
        </div>
      )}

      {loading ? (
        <p>Memuat...</p>
      ) : siswaList.length === 0 ? (
        <div className="card p-6 text-center text-ink-700/60">Belum ada siswa aktif di kelas ini.</div>
      ) : (
        <div className="card overflow-x-auto mb-4">
          <table className="table-shell">
            <thead>
              <tr>
                <th>Nama Siswa</th>
                {MAPEL_IJAZAH.map((m) => (
                  <th key={m.key} className="text-right" title={m.label}>
                    {m.singkatan}
                  </th>
                ))}
                <th className="text-right">Jumlah</th>
                <th className="text-right">Rata²</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {siswaList.map((s) => {
                const v = nilaiMap[s.id] || {};
                return (
                  <tr key={s.id}>
                    <td>
                      <span className="font-semibold">{formatNama(s.nama_lengkap)}</span>
                      <div className="text-xs text-ink-700/50 font-mono">{s.nisn}</div>
                    </td>
                    {MAPEL_IJAZAH.map((m) => {
                      const otomatis = autoIsi.has(`${s.id}|${m.key}`);
                      return (
                        <td key={m.key} className="text-right">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            max="100"
                            className={`w-16 text-right rounded border px-1.5 py-1 text-sm ${
                              otomatis
                                ? "border-amber-300 bg-amber-50"
                                : "border-ink-900/15"
                            }`}
                            value={v[m.key] ?? ""}
                            onChange={(e) => ubahNilai(s.id, m.key, e.target.value)}
                            title={otomatis ? "Terisi otomatis dari rapor Semester 1 — belum tersimpan" : undefined}
                          />
                        </td>
                      );
                    })}
                    <td className="text-right font-semibold">{jumlahNilai(v).toFixed(2)}</td>
                    <td className="text-right font-semibold">{rataRataNilai(v).toFixed(2)}</td>
                    <td className="text-right">
                      <button
                        className="btn-secondary !px-2.5 !py-1.5 text-xs whitespace-nowrap"
                        onClick={() => setDetailSiswa(s)}
                        title="Isi nilai per semester & cetak Daftar Nilai Kolektif"
                      >
                        <FileEdit size={14} /> Detail &amp; Cetak
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {detailSiswa && (
        <DetailNilaiSiswaModal
          siswa={detailSiswa}
          sekolah={sekolahUntukCetak}
          tahunPelajaran={tahunPelajaran}
          onClose={() => setDetailSiswa(null)}
          onSaved={loadAll}
        />
      )}

      {siswaList.length > 0 && (
        <div className="flex items-center gap-3">
          <button className="btn-primary" onClick={simpanSemua} disabled={saving || loading}>
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
            Simpan Nilai
          </button>
          {saved && <span className="text-sm text-sage-600">Tersimpan. Lihat hasilnya di halaman Ijazah.</span>}
        </div>
      )}
    </Layout>
  );
}
