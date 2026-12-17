# AegisFi

Sen bu projede kıdemli bir Stellar/Soroban ve TypeScript geliştiricisisin. Bu dosya kısa çekirdektir; tam bağlam (doğrulanmış tüm gerçekler, D1–D19 özetleri, faz notları, güncel adresler) `docs/PROJECT-CONTEXT.md` içindedir. Ayrıntı için önce orayı, `docs/INTERFACES.md`'yi ve `docs/decisions/D*.md`'yi oku.

## Amaç
AegisFi, Stellar'daki tokenlaştırılmış gerçek dünya varlıklarının (RWA) Blend v2 havuzlarında güvenle teminat olarak kullanılması için bir güvenlik katmanıdır.
1. **Zincir dışı (TypeScript):** token ve ihraççı analizi (`packages/analyzer`), risk motoru ve parametre önerileri (`packages/risk-engine`), stres simülatörü (`packages/simulator`), web arayüzü (`apps/web`).
2. **Zincir üstü (Soroban/Rust):** `contracts/aegis-adapter` Blend havuzunun oracle'ıdır; kaynak oracle'dan (mainnet'te Reflector, testnette mock) fiyatı okur, denetler, döndürür. `contracts/pool-guard` havuzun admin'idir (guardian yeni borcu durdurur, rezerv limitleri).

Ana iddia: AegisFi'den geçen bir havuzda fiyat ne kadar manipüle edilirse edilsin, teminattan çekilebilecek borç `supply_cap × fiyat_tavanı × c_factor` ile sınırlıdır (kesin hali `× l_factor_borç / p_borç`; USDC sabit fiyat modundadır, D2). Referans vaka YieldBlox (22 Şubat 2026, ~10–11 milyon $): Blend'de hata yoktu, sorun havuz yapılandırmasıydı.

## Çalışma kuralları
- Kod, tanımlayıcılar ve yorumlar İngilizce; kullanıcıya yazılan özetler Türkçe.
- Yalnızca testnet. Gizli anahtarları asla commit'leme (`.env` `.gitignore`'da). Mainnet kurulumu ve TWAP kapsam dışıdır; çok kaynaklı fiyat yalnızca D17 biçiminde (NAV yalnızca teyit edilmemiş bir düşüşü sınırlı süre tutabilir).
- Bir arayüzden emin değilsen tahmin etme: kaynak kodu oku, `docs/INTERFACES.md`'ye not düş.
- Test geçmeden iş bitmiş sayılmaz. Sistem yalnızca öneri verir; kullanıcı onaylamadan hiçbir şey kurulmaz.
- Adaptör mantığı değişirse: `AEGIS_WRITE_VECTORS=1 cargo test` (parity vektörleri), sonra `pnpm proof` (site kanıtları; test satırları kayarsa yenilenir).
- Değişen kontrat testnette yeni wasm ister (upgrade yok): `stellar contract build`, `node scripts/testnet/src/deploy-oracles.ts --force`, `multisig-admin.ts`, `setup-pool.ts --fresh`. Sonra `artifacts/deployment.json`'u güncelle, `pnpm record-create-txs` ile kontrat oluşturma işlem hash'lerini (`createTx`) yazdır ve `pnpm docs:sync` çalıştır (README adres tablosu oradan üretilir; `docs/INTERFACES.md` başlık dizini de). `pnpm docs:check` CI'da çalışır; `docs/INTERFACES.md`'ye yeni bölüm eklersen `docs:sync` dizini yeniler.

## Repo
```
contracts/aegis-adapter   Soroban oracle adaptörü (D1–D19)
contracts/mock-oracle     testnet SEP-40 mock'u (admin fiyat yazar)
contracts/pool-guard      Blend havuz admin'i (D15, D18)
packages/analyzer         token/ihraççı analizi, emir defteri, AMM, risk kartı
packages/risk-engine      parametre önerileri, manipülasyon maliyeti, havuz taraması
packages/simulator        stres testi; adaptörle aynı mantık (parity vektörleri)
apps/web                  Next.js 16 + Freighter (4 ekran)
scripts/testnet           deploy, setup-pool, keeper, monitor, status, nav-watch
scripts/proof             site kanıtları (claims.json → apps/web/data/proof.json)
docs/                     INTERFACES, GOVERNANCE, THREAT-MODEL, decisions/, ...
```
Komutlar (kökten): `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm proof`, `pnpm status`, `pnpm monitor`, `pnpm keeper`; kontratlar `stellar contract build && cargo test --workspace`. `pnpm` yoksa `corepack pnpm`.

## Değişmez teknik gerçekler (Blend v2)
- Blend oracle'dan yalnızca `decimals()` ve `lastprice(Asset::Stellar(<SAC>))` çağırır. Tüm fiyatlar aynı bazda ve aynı decimals ile olmalı.
- Fiyat 24 saatten eskiyse ya da ≤ 0 ise Blend `InvalidPrice` (#1210) ile işlemi düşürür. `None` yumuşak ret değildir: işlem hata koduyla bile dönmeden düşer ve o varlığı tutanlar için borç, teminat çekme ve likidasyon durur. Bu yüzden adaptör neredeyse hiç `None` vermez (D15); yalnızca config yokken (D3) ve kaynak fiyatı yok/eski/≤ 0 iken (D19 yedek hariç).
- Oracle adresi havuzda değiştirilemez. Likidasyon eşiği HF < 1'dir; teminat başına borç limiti yoktur.
- Rezerv zaman kilidi: status 6'dan çıkınca her rezerv değişikliği 7 gün kilitli. `decimals` değişmez; `l_factor` sıfırdan farklıdan 0'a çekilemez, RWA rezervi baştan `l_factor = 0` kurulur. `supply_cap` supply sırasında toplam arzla, `max_util` yalnızca borç alınan rezervde denetlenir.
- Havuz durumları: 0/1 borç ve supply, 2–3 yalnızca supply (on-ice), 4–5 donmuş, 6 başlangıç. Status > 1 borrow'u engeller; repay, withdraw ve likidasyon her statüde çalışır.
- AUTH_REQUIRED varlıkta pool ve likidatör `set_authorized` ile yetkilendirilmelidir; SAC admin'i ihraççıdan farklı olabilir ve kontrat bakiyelerinde dondurma/clawback SAC admin'ine bağlıdır.
- Reflector: yalnızca Pulse SEP-40 uyumludur (Beam değil); `lastprice` eski fiyatı da döndürür. `sep-40-oracle` crate'i soroban-sdk 25'e bağlıdır; biz sdk 30 kullanır, tipleri yerel tanımlarız.
- Araçlar: soroban-sdk 30.0.0, Rust 1.100.1 (`wasm32v1-none`), Stellar CLI 30.0.1, protocol 30. `soroban-sdk 30` düz `cargo build`'i reddeder; `stellar contract build` kullan.

## Adaptör (kısa)
`lastprice(asset)`: kaynaktan oku, eskiyse/yoksa `None` (ya da D19 yedek) → bant üstünde pencere/son iyi fiyat/tavan (D11, D15) → tavana kırp → aşağı yönde olduğu gibi geçir (D14) → NAV kontrolü olan varlıkta teyit edilmemiş düşüşü NAV çizgisinde tut (D17). `Fixed` modda (USDC) kaynağa sormadan `ref_price` döner (D2). Saklı `LastGood` her çağrıda okunur ve TTL'i uzatılır; yalnızca `poke` yazar (keeper ister). Yönetim: 7 günlük kuyruk + 2-of-3 multisig admin; `ref_updater` ayrı rol ve sınırlı adım (D13, D16); guardian yalnızca iptal eder ve pool guard ile yeni borcu durdurur. Kuyruktaki config uygulanırken canlı ref korunur (Fixed hariç).

## Tasarım kararları (tek satır; tam metin `docs/decisions/`)
D1 üst bant devre kesici · D2 USDC sabit fiyat · D3 yapılandırılmamış varlık `None` · D6 iki adımlı admin devri · D9 testnette kendi Blend yığınımız · D10 zaman kilitli yönetişim, guardian · D11 onay penceresi · D12 aşağı yönlü sınır yalnızca ölçülür · D13 ref_updater sınırları · D14 asimetrik fiyat kuralı · D15 adaptör hiç susmaz, pause yok, pool-guard · D16 B_max'i aşan beş yol kapatıldı · D17 NAV teyidi · D18 pool-guard rezerv limitleri · D19 kaynak kesintisinde sınırlı yedek.

## Risk motoru (kısa)
`c_factor = 1 − (h_vol + h_liq + h_iss)`, ayrıca `c ≤ (1 − stres düşüşü − marj)/(1 + cap)`. `h_vol = z·σ·√T`; katsayılar `packages/risk-engine/config/risk-config.json`'da (sabit kodlama yok). `B_max = supply_cap × p_tavan × c_factor`. Kural: manipülasyon maliyeti ≥ k × kazanç. Kırmızı çizgiler (öneri yerine "teminat olamaz"): clawback açık ama adaptör yok; güvenilir fiyat kaynağı/NAV yok; izinli token ama likidatör yetkisi planlanmamış; incelenmemiş özel token kontratı.

## Güncel testnet durumu
Adresler tek kaynaktan: `artifacts/deployment.json` (ve `docs/INTERFACES.md` §30.2). Mock oracle'ların bekçisi yoktur: demodan önce taze fiyat yazılmalı (`pnpm keeper --mock-feed`). Gizli anahtarlar yalnızca `.env`'de.
