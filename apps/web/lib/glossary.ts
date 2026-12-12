/**
 * What the Blend and AegisFi parameter names mean, in one or two plain
 * sentences. The screens keep the technical name visible (it is what the
 * contracts and the docs use) and show this on hover and keyboard focus
 * (components/Plain.tsx, `Gl`).
 */
export const GLOSSARY: Record<string, string> = {
  c_factor: 'Collateral factor: the share of the collateral\'s value that counts toward borrowing. 0.80 means $100 of this token lets someone borrow at most $80 (before the other limits).',
  l_factor: 'Liability factor: how much extra weight a borrowed asset gets. For the RWA it stays 0, so the RWA can be used as collateral but never borrowed.',
  supply_cap: 'The most of this token the pool accepts in total. It is the main lever on the worst case, because B_max is proportional to it.',
  max_util: 'Utilization ceiling: the most of the lent asset (USDC) that can be borrowed out, as a share of what lenders supplied. It limits how much an oracle attack could take.',
  util: 'Target utilization: the borrowed share of the pool where interest rates start to rise steeply.',
  min_collateral: 'The smallest collateral value (in USD) a position must keep. It stops positions too small to be worth liquidating.',
  B_max: 'The most anyone can borrow against this token: supply_cap × price ceiling × c_factor. It holds however far the market price is pushed.',
  NAV: 'Net asset value: the issuer\'s own published price for one token. It is a reference that a thin market cannot move.',
  ref_price: 'The reference price the adapter compares market prices against, usually the issuer\'s NAV.',
  backstop: 'Money that lenders\' losses are paid from first: BLND:USDC pool shares deposited by backstop providers. A pool is activated only above a size threshold.',
  'on-ice': 'A pool status where no new borrowing is possible but supplying, repaying, withdrawing and liquidating still work.',
  health_factor: 'Collateral value (after c_factor) divided by borrowed value (after l_factor). Below 1 a position can be liquidated.',
  liquidation: 'When a position\'s health factor falls below 1 anyone can repay part of its debt and take collateral in return.',
  oracle: 'The contract Blend asks for prices. Here it is the AegisFi adapter, which checks the market price before returning it.',
  adapter: 'The AegisFi oracle contract: reads a source price, caps it, and answers Blend.',
  multisig: 'An account that needs several keys to sign (here 2 of 3) before it can change anything.',
  timelock: 'A wait (7 days) between queueing a change and applying it, so others can see it and react.',
  freeze: 'The issuer can lock a holder\'s balance. If it locks the pool\'s balance, the collateral cannot move.',
  clawback: 'The issuer can take tokens back from any holder, including the pool.',
};

/** The same entries in Turkish. Parameter names stay as the contracts spell them. */
export const GLOSSARY_TR: Record<string, string> = {
  c_factor: 'Teminat faktörü: teminatın değerinin borçlanmaya sayılan payı. 0,80, bu tokenin 100 $\'ı ile en çok 80 $ borçlanılabileceği anlamına gelir (diğer limitlerden önce).',
  l_factor: 'Borç faktörü: borçlanılan varlığa verilen ek ağırlık. RWA için 0 kalır; RWA teminat olur ama asla borç alınamaz.',
  supply_cap: 'Havuzun bu tokenden toplamda kabul ettiği en yüksek miktar. B_max ona orantılı olduğu için en kötü durumun ana ayarıdır.',
  max_util: 'Kullanım tavanı: borç verilen varlığın (USDC) arz edilenin ne kadarının borç alınabileceği. Bir oracle saldırısının alabileceği tutarı sınırlar.',
  util: 'Hedef kullanım: faiz oranlarının sert yükselmeye başladığı borçlanma payı.',
  min_collateral: 'Bir pozisyonun tutması gereken en düşük teminat değeri (USD). Likidasyona değmeyecek kadar küçük pozisyonları önler.',
  B_max: 'Bu token karşılığında en çok borçlanılabilecek tutar: supply_cap × fiyat tavanı × c_factor. Piyasa fiyatı ne kadar itilirse itilsin geçerlidir.',
  NAV: 'Net varlık değeri: ihraççının kendi yayımladığı, token başına fiyat. İnce bir piyasanın oynatamayacağı bir referanstır.',
  ref_price: 'Adaptörün piyasa fiyatlarını karşılaştırdığı referans fiyat; genellikle ihraççının NAV\'ı.',
  backstop: 'Borç verenlerin zararlarının ilk karşılandığı fon: backstop sağlayıcılarının yatırdığı BLND:USDC havuz payları. Havuz yalnızca bir büyüklük eşiğinin üstünde etkinleşir.',
  'on-ice': 'Yeni borçlanmanın kapalı, ama arz etme, geri ödeme, çekme ve likidasyonun çalıştığı havuz durumu.',
  health_factor: 'Teminat değerinin (c_factor sonrası) borç değerine (l_factor sonrası) oranı. 1\'in altında pozisyon likide edilebilir.',
  liquidation: 'Bir pozisyonun sağlık faktörü 1\'in altına düşünce herkes borcunun bir kısmını ödeyip karşılığında teminat alabilir.',
  oracle: 'Blend\'in fiyat sorduğu kontrat. Burada, piyasa fiyatını döndürmeden önce denetleyen AegisFi adaptörüdür.',
  adapter: 'AegisFi oracle kontratı: kaynak fiyatı okur, tavana kırpar ve Blend\'e yanıt verir.',
  multisig: 'Bir şeyi değiştirebilmesi için birden fazla anahtarın (burada 3 üzerinden 2) imzası gereken hesap.',
  timelock: 'Bir değişikliğin kuyruğa alınması ile uygulanması arasındaki bekleme (7 gün); başkaları görüp tepki verebilsin diye.',
  freeze: 'İhraççı bir sahibin bakiyesini kilitleyebilir. Havuzun bakiyesini kilitlerse teminat hareket edemez.',
  clawback: 'İhraççı havuz dahil her sahipten tokenleri geri alabilir.',
};

/** The explanation for a name, or null when there is none. */
export const explain = (key: string, lang: 'en' | 'tr' = 'en'): string | null => (lang === 'tr' ? (GLOSSARY_TR[key] ?? GLOSSARY[key]) : GLOSSARY[key]) ?? null;
