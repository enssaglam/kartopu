# Kartopu · Yeni görünüm · 2026.12.01.5

Özet, Portföy ve Temettü ekranları seçilen yeşil-altın tasarıma göre yenilendi.

- Özet: TL/USD geçişi, portföy değeri, mevcut pozisyonların maliyeti, fiyat kazancı,
  ayrı gösterilen temettü geliri, yıllık hedef ve ilan edilmiş yaklaşan ETF ödemesi.
- Portföy: Tümü/BIST/ABD filtresi, değer/isim/getiri sıralaması, logolu varlık
  kartları ve güncel dolar kuruyla hesaplanan piyasa ağırlıkları. Ayrıntı ve alım
  ekleme işlemleri varlık kartına dokunarak açılır.
- Temettü: seçilebilir yıl, Beklenen/Alınan görünümleri ve Hesabıma Geçti formu.
  Gelecek ödeme günü için bu düğme açık değildir. Adet ve brüt tutar kontrol edilir;
  istenirse aracı kurumda görünen gerçek net toplam girilir. Ödeme yalnızca form
  kaydedildiğinde gelire eklenir; aynı açıklanan ödeme ikinci kez önerilmez.
  Aracı kurumun kredilendirme günü ilan edilen ödeme gününden farklı olsa bile
  kaynak ödeme bağlantısı korunur.
- Hedef: USD veya TRY seçilebilir. Var olan pozitif TRY hedefi korunur. Daha önce
  hedef belirlenmemişse varsayılan hedef 500 USD'dir. Hedef ilerlemesi seçilen
  takvim yılının gerçek ödeme kayıtlarına dayanır; gelecekteki ödemeler eklenmez.
  TRY ödemelerinin USD karşılığı güncel kurla çevrilir.
- Alt menü beş sekme: Özet, Portföy, Temettü, Takvim, Diğer. Simülasyon ve Ayarlar
  Diğer menüsündedir. Koyu tema desteklenir.

## Yükleme

Bu paket yalnızca public/app.js, public/styles.css ve public/sw.js dosyalarını
hedef klasörleriyle içerir. Netlify sunucu fonksiyonları değiştirilmez.

1. ZIP'i Tümünü ayıkla ile çıkarın.
2. GitHub'da en üst kartopu deposunda Add file > Upload files'i açın.
3. Paket içindeki Kartopu-v5-Otomatik-Fiyat klasörünü sürükleyin.
4. Commit changes ile kaydedin ve Netlify yayınının tamamlanmasını bekleyin.
5. iPhone'da Kartopu > Ayarlar > Uygulamayı Güncelle'ye basın. Yeni görünümde
   ayarlar Diğer > Ayarlar ve Yedekleme yolundadır.

Aynı adres ve yerel portföy anahtarı kullanılır. Portföyler, işlem geçmişi,
temettü kayıtları ve cihaz bildirim aboneliği korunur. Yedek dışa/içe aktarma
Ayarlar ve Yedekleme bölümündedir. Yeni net tutar alanı boşsa mevcut stopajlı
hesaplama devam eder; doluysa girilen gerçek net ödeme kullanılır.

Önizlemedeki örnek kayıtlar ve deneme verileri bu pakete dahil değildir.
Yerel kontroller: node --test tests/*.test.cjs
Tarayıcıda TL/USD, piyasa filtresi, sıralama, net ödeme kaydı, hedef ilerlemesi,
beş sekmeli gezinme, koyu tema ve 375 piksel içerik genişliği kontrol edildi.
