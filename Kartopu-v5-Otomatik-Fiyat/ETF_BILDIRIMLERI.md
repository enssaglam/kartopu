# Kartopu ETF ödeme günü hatırlatmaları

JEPQ ve SCHD için ilan edilmiş ödeme tarihlerini Takvim ve Ayarlar ekranlarında gösterir.
Cihaz başına iki ETF ayrı seçilir. Kullanıcı Bildirimleri Etkinleştir düğmesine basıp
iPhone bildirim iznini verdikten sonra kayıt başlar. Uygulama kapalıyken Web Push
kullanılır. iPhone'da iOS 16.4 veya üzeri ve ana ekran uygulaması gerekir.

## Kaynaklar

JEPQ düzenli gelir takvimi J.P. Morgan'ın ABD dağıtım takviminden okunur. Kanada
JEPQ ürünü kullanılmaz. Koşullu sermaye kazancı tarihleri kesin ödeme gibi eklenmez.
Nasdaq'taki ilan edilmiş gerçek kayıtlar takvimdeki aynı temettü ayrılma tarihine
ait planlanmış ödeme tarihini geçersiz kılar. SCHD ödeme tarihleri Schwab'ın kendi
ürün sayfasındaki Payable Date sütunundan okunur. Kaynakta gelecek ödeme tarihi
yoksa yeni bir tarih tahmin edilmez. Kaynak biçimi değişir veya erişilemez olursa
son kayıtlar tarihleriyle gösterilir; 14 günden eski kayıtlarla bildirim gönderilmez.

## Bildirim altyapısı

- Netlify Functions V2: dividend-calendar, push-subscription, etf-reminder-job.
- Netlify Blobs: cihaz aboneliği, seçilen ETF'ler, VAPID anahtarları ve teslim kayıtları.
- VAPID anahtarları ilk kullanımda sunucuda bir kez otomatik oluşturulur, sonraki
  yayınlarda korunur. Gizli anahtar tarayıcıya veya GitHub'a gönderilmez.
- Bildirim zamanı Europe/Istanbul 10.00. Zamanlama UTC 07.00; aynı saat içindeki
  15/30/45. dakika çalışmaları başarısız gönderimleri tekrar dener. Aynı cihaz,
  ETF ve ödeme günü için başarılı bildirimler tekrar gönderilmez.
- Bildirim, paranın hesaba geçtiğini veya kullanıcının temettüye hak kazandığını
  doğrulamaz. Bildirim içeriği sadece fonun ilan edilen ödeme gününü hatırlatır.
- Portföy, adet, maliyet ve bakiye sunucuya gönderilmez. Cihaz yönetim belirteci,
  portföy yedeğinden ayrı kartopu_push_v1 anahtarında yerel olarak saklanır.
- Bildirimler kapatıldığında cihazın sunucu kaydı ve tarayıcı aboneliği kaldırılır.
  Ulaşılamayan cihazlar 404/410 yanıtlarıyla temizlenir.
- Sunucuya ulaşılamadığında bildirim teslimi garanti edilemez; son kontrol zamanı
  ekranda gösterilir. iPhone Odak/Bildirim ayarları görünme zamanını etkileyebilir.

## Yayın

Netlify deposunun kökündeki netlify.toml, uygulamanın base dizinini
Kartopu-v5-Otomatik-Fiyat olarak belirler. Npm bu dizindeki package-lock.json ile
bağımlılıkları kurar. fonksiyonlar Netlify tarafından paketlenir; PDF okuyucu dosyaları
yayın paketlerine açıkça dahil edilir. Herhangi bir anahtarın elle ortam değişkenine girilmesi gerekmez.

1. Paket içindeki netlify.toml ve Kartopu-v5-Otomatik-Fiyat klasörünü GitHub
   deposunun kökünde Upload files ile yükleyin. Klasör yapısını koruyun.
2. Netlify yayınının Published olmasını bekleyin.
3. /.netlify/functions/dividend-calendar yanıtında JEPQ ve SCHD kayıtlarını,
   /.netlify/functions/push-subscription yanıtında yalnızca publicKey bulunduğunu
   kontrol edin. Gizli anahtar bir API yanıtında bulunmamalıdır.
4. Netlify Functions ekranında etf-reminder-job zamanlamasını doğrulayın.
5. iPhone ana ekranından Kartopu'yu açıp Ayarlar > Uygulamayı Güncelle seçin.
6. Takvim > Bildirimleri Etkinleştir, ardından Test Bildirimi Gönder'i kullanın.
   Uygulamayı kapatıp test bildiriminin Bildirim Merkezi'nde göründüğünü doğrulayın.

Yeni kod yerelde doğrulandı; gerçek iPhone izni, Netlify Blobs ve Apple push
teslimi üretim yayını ve cihaz kaydı tamamlanmadan doğrulanamaz.

## Yerel doğrulama

Depo kökünden: node --test tests/*.test.cjs

Kapsam: ödeme günü/temettü ayrılma tarihi ayrımı, resmi takvimlerin ayrıştırılması,
koşullu dağıtımların dışlanması, İstanbul saati, tekrar bildirimlerin önlenmesi,
bağımsız ETF tercihleri, geçici/kalıcı gönderim hataları, anahtarların kalıcılığı,
yetkisiz cihaz değişikliklerinin reddi ve bildirim tıklamasının Takvim'i açması.
