## [2026-12-14] Boyut taraması gün içinde tekrar tekrar başlıyordu

Sebep — Boyutlar sekmesi kapalıyken biriken değişiklikler 5.000 klasörü aşınca kök klasör "derin" işaretleniyor, sekme her açıldığında bütün ağaç yeniden taranıyordu. Bu tarama son tarama zamanını da güncellemiyordu. Açılışta bir saatten eski ölçüm yenileniyor, kullanıcının böldüğü boşta tarama 15 dakika sonra baştan deneniyordu. Sekmeden çıkmak da süren taramayı iptal edip dönüşte baştan başlatıyordu.

Çözüm — Otomatik tam tarama için hem son biten taramanın hem son otomatik denemenin üstünden bir gün geçmesi gerekiyor. Büyük değişiklikler taramayı başlatmıyor, klasörü ⏳ ile işaretliyor. Sınır aşılınca yalnızca en derindeki değişiklikler üst klasörlerinde birleşiyor. Tek başına taranan klasörün zamanı ayrı tutuluyor ve ⏳ üzerinde gösteriliyor. İpucu `title` ile WKWebView'da görünmediği için kendi kutumuzla çiziliyor. Başlayan tam tarama sekmeden çıkınca, pencere arkaya geçince veya kullanıcı Mac'in başına dönünce kesilmiyor. Yalnızca artımlı güncelleme duruyor.

Kural — Otomatik tarama başlatan her kod yolu `auto_scan_due` denetiminden geçmeli. Olay kuyruğu dolması tek başına tarama başlatmamalı. `set_active(false)` süren tam taramayı iptal etmemeli.

## [2026-12-14] Elle yeniden tarama sonrası satırlar eski indeksin kimliklerini kullanıyordu

Sebep — `index_rebuilt` yalnızca otomatik kurtarmadan sonra gönderiliyordu. Elle yeniden tarama ve izlenen klasör değişikliği de indeksi değiştiriyor ama arayüze haber vermiyordu. Satır önbelleği sınırlanınca yeniden yüklenen satır, eski kimlikle yeni indeksteki başka bir dosyayı gösterebilirdi.

Çözüm — İndeksin değiştiği her yerde `index_rebuilt` gönderiliyor. Arayüz eski sonuçları ve seçimi temizleyip sorguyu yeniden çalıştırıyor.

Kural — `cache` değişkenine yeni indeks atayan her kod yolu `index_rebuilt` göndermeli.

## [2026-12-14] Sağ tık menüsü açılırken pencere kilitleniyor, olay kaybında bellek 1 GB'ı aşabiliyordu

Sebep — Süreç örneğinde AppKit menü döngüsündeyken ikinci bir Tauri menü isteği aynı kaynak tablosu kilidini bekliyordu. WebKit ana işlemden yanıt alamadığı için otomatik yeniden yükleme de sonuç vermedi. Ayrı bir sorun olarak, otomatik kurtarma sırasında hem eski indeks hem tüm dosyaların geçici ağacı hem yeni indeks bellekte tutuluyordu. Tek düşük öncelikli işçi uzun süre bir çekirdeği kullanabiliyordu.

Çözüm — Sağ tık menüsü kaynak tablosundan çıkarılıyor ve kilit bırakıldıktan sonra açılıyor. Aynı anda tek menü hazırlanıyor. Otomatik kurtarma dizinleri sırayla işliyor, kısa aralar veriyor ve sonuçları geçmiş olaylar uygulandıktan sonra gösteriyor. Açılışta ve çalışma sırasında klasör olayları tek işçide işleniyor. Dosya güncellemelerinde aynı üstveriyi ikinci kez okumak gerekmiyor. Odak dışı olaylar sınırlı bir kuyrukta birikiyor. Büyük listelerde doğrudan ikili tampon okunuyor, satır önbelleği görünür alanı koruyarak sınırlanıyor ve boyut ile tarih sıralaması tek işçide yapılıyor.

Kural — Sağ tık açıkken tekrar sağ tıkla, menüyü kapatıp farklı bir işlem dene. Boşta ve kurtarma sırasında ayrı ölçüm al. Ana süreç ve WebKit için macOS bellek kullanımını birlikte kontrol et. RSS tek başına sıkıştırılmış belleği göstermiyor.

## [2026-12-14] Pencere arka plana geçince ve arama boşta kalınca indeks sıkıştırması CPU ve RAM tüketiyordu

Sebep — Her odak kaybının ardından 10–20 saniye içinde ve arama yokken beş dakikada bir isim ağacının tamamı kopyalanıp tüm çekirdeklerle sıkıştırılıyordu. Ayrıca yoğun dosya hareketinde macOS kök için `MustScanSubDirs | UserDropped` bildirdiğinde tam tarama genel iş parçacığı havuzunu kullanıyor ve aramayı bekletiyordu.

Çözüm — Mevcut indeksin kaydı için değişiklik, en az 30 dakikalık kayıt yaşı ve en az beş dakika arama yapılmaması gerekiyor. İlk tarama ve yeniden oluşturulan indeks erken kaydedilebilir. İsim haritası ve kayıtlar kopyalanmadan tek iş parçacığında yazılıyor. Otomatik kurtarma ve günlük boyut bakımı düşük öncelikli çalışıyor. Kurtarma sırasında eski indeks kullanılabilir. Yeni indeks, tarama sırasında biriken olaylar uygulandıktan sonra devreye giriyor. Odak dışı canlı arama yenilemeleri birleştiriliyor.

Kural — Pencere geçişini, arama zamanlayıcısını ve olay kaybını ayrı sına. Değişmeyen indeksin yazılmadığını, eski önbelleğin okunduğunu, başarısız kaydın yeniden denenebildiğini ve yeni indeksin eski satır kimliklerini kullanmadığını doğrula.

## [2026-12-14] Çoklu seçimde silme onayı sayıyı veya bulut uyarısını göstermiyordu

Sebep: Rusça ve Ukraynacada 21 sayısı da tekil biçimi seçiyor. Bazı çoğul biçimleri eksik olduğu için metin İngilizceye dönüyordu. Bulut uyarısı yalnızca tüm yollar buluttaysa gösteriliyordu.

Çözüm: Dile özgü sayı biçimleri eklendi. Tek onay penceresinde yerel ve bulut öğelerinin sayıları ayrı gösteriliyor. Güncelleme menüsü de bu sürümle birlikte fork yayınını açıyor.

Kural: Desteklenen dillerde çeviri motoruyla 0, 1, 2, 3, 5, 11, 21 ve bir milyon öğeyi dene. Karışık seçimde iptalin iki işlemi de engellediğini doğrula.

## [2026-12-14] Davranış ayarları 13 dilde İngilizce görünüyordu

Sebep: Çeviri testi yalnız seçilmiş anahtarları denetliyordu. Davranış ayarları, bazı menü öğeleri ve sonuç sayaçları kapsam dışındaydı.

Çözüm: Eksik çeviriler tamamlandı. Test, uygulamada kayıtlı tüm dil paketlerini doğrudan karşılaştırıyor.

Kural: Yeni arayüz metinleri için tüm dillerde hem anahtarı hem değişkenleri kontrol et.

## [2026-12-14] Yeniden tarama sonrası ilk sıralama tüm dosyaları yeniden okuyordu

Sebep: İlk indeksleme boyut ve tarihleri alıyor, elle veya olaylarla başlayan yeniden tarama bu alanları boş bırakıyordu. İlk sıralamada her eksik kayıt için yol oluşturulup dosya sistemi sorgulanıyordu.

Çözüm: Masaüstündeki iki tarama yolu aynı indeks kurucuyu kullanıyor. macOS toplu dosya bilgisi okumasını desteklemeyen klasörlerde normal tarama devam ediyor.

Kural: İlk tarama ve yenilemede aynı alanların dolduğunu doğrula. İptal edilen sonuç mevcut indeksi değiştirmemeli.

## [2026-12-14] Klasörlerin gösterilen boyutu sıralamaya katılmıyordu

Sebep: Dosya indeksinde klasör boyutu -1. Liste ayrı boyut ağacındaki ölçümü gösterirken sıralama yalnız indeks değerini kullanıyordu.

Çözüm: Boyut gösterimi açıksa mevcut ölçümleri dizinlerle eşleştir. Ölçümü bulunmayan klasörün eski davranışını koru. Sıralama yeni bir disk taraması başlatmaz.

Kural: Aynı adla farklı konumlarda bulunan klasörleri, ölçülmeyen klasörü ve dosyaları birlikte test et.

## [2026-12-14] Satırların görünmesi simgeleri bekliyor, hata alan satır yeniden yüklenemiyordu

Sebep: Satır yanıtında macOS simgeleri sırayla üretiliyordu. Hatalı istek yükleniyor işaretini bırakıyor, eski istek yeni sorgunun işaretini silebiliyordu. Sıralama hatası da önceki sorgunun satırlarını ekranda bırakabiliyordu.

Çözüm: Simgeler görünür aralığa göre ayrı işçilerde hazırlanıyor. İstekler yalnız kendi sürümlerini güncelliyor. Sıralama başarısız olursa güncel liste korunuyor.

Kural: İlk satır gecikmesini WebView üzerinden ölç. Önbellekteki simgeler, eski yanıtlar ve başarısız isteklerden sonra tekrar yükleme için test çalıştır.

## [2026-12-12] Arayuz izleyicisi pencere gorunmezken sayfayi yeniden yukluyordu (370 kez)

Sebep: `renderer_watchdog` 60 sn kalp atisi gelmezse webview'i yeniden yukluyor. "Gorunur" kontrolu yalnizca `is_visible && !minimized` idi; baska pencerelerin arkasinda, baska Space'te ya da ekran kilitliyken macOS web icerigini askiya aldigi icin kalp atisi gelmiyor ve sayfa yeniden yukleniyordu (`renderer-health.log`'da 370 kayit, 15-40 dk'da bir). Her yukleme acik sekmeyi, aramayi ve boyut gorunumunu sifirliyordu.

Cozum: Pencere `NSWindow.occlusionState` ile ekranda degilse gizli sayilir; ana is parcacigi 2 sn icinde cevap vermezse gorunur sayilir (gercek donma yine kurtarilir).

Kural: macOS'ta "pencere gorunur mu" icin `is_visible` yetmez; askiya alinan web icerigine bagli zaman asimlari occlusion durumunu da kontrol eder.

## [2026-12-12] Boyut ekraninda Drive'a her geciste yeniden tarama

Sebep: Agacta tek kok tutuluyor. Ev klasoru agacinda Drive'a tiklayinca bulut taramasi Ev agacinin icine asilaniyor, kok Ev olarak kaliyordu. Arayuz yeniden kullanim icin "kok bir bulut klasoru mu" diye baktigindan Drive her tiklamada yeniden taraniyordu. Ev yeniden taranirken de Drive'in bulut olcumu siliniyordu; ilgisiz bir koke gecince onceki agac tamamen kayboluyordu.

Cozum: Motor bulut taramasi yapilan klasorleri zamaniyla tutar (`cloud_scans`, snapshot v4'e yazilir). Duz tarama bunlari geri asilar; bulut klasorunun icindeki tazeleme bulut taramasi olarak kalir. Ilgisiz bir koke geciste onceki agac rafta tutulur. Yeniden kullanim karari artik backend'de (`start_size_scan` -> reused/started/refused).

Kural: "Bu klasor taze mi" karari agacin kokune degil, o klasoru olcen taramaya (zaman + bulut mu) bakilarak verilir; karar tek yerde (motor) olur.

## [2026-12-12] Boyuta gore siralayinca menu acilmiyor, satirlar bos; arama gec geliyor

Sebep: (1) Kucuk resim (QuickLook) isleri rayon global havuzunda calisiyordu; bulut filtresi `"Google Drive"` (bosluklu) arıyordu ama yol `CloudStorage/GoogleDrive-...`. Buyuk Drive dosyalarinin basligini okumak indirmeyi tetikleyip 12 is parcacigini kilitledi; ayni havuzu kullanan dugum/arama isleri ve onlari bekleyen 8 tokio isci tikandi (`sample` ile goruldu). (2) Tam disk boyut taramasi da global rayon havuzunda tum cekirdeklerle calisip aramayla yarisiyordu.

Cozum: Kucuk resimler ayri 3 is parcacikli havuzda, eskiyen istekler atlanir, bulut kokleri + SF_DATALESS/partial durumu filtrelenir. Boyut taramalari kendi havuzunda (cekirdeklerin yarisi, QOS_CLASS_UTILITY).

Kural: Yavas/IO bekleyen isler (kucuk resim, disk taramasi) arama ile ayni rayon global havuzuna konmaz; ayri, sinirli havuz kullanilir.

## [2026-12-11] Arama "Araniyor..." ekraninda 66 sn takildi

Sebep: Arama istekleri FSEvent isleyen ayni arka plan dongusunde kuyruga giriyor. Yeni otomatik gunluk boyut taramasi (kok `/`) Google Drive'daki inmemis (dataless) klasorleri listeledi; listeleme File Provider'a klasoru buluttan getirtti, binlerce yeni giris FSEvent firtinasi olarak indekse eklendi (`sample`: dongu %97 `handle_fs_events` -> `create_node_slab...`). Bu surede arama bekledi.

Cozum: Otomatik ve normal taramalar `fstat` ile `SF_DATALESS` klasorlere girmez ("yalniz bulutta" sayilir); yalnizca kullanicinin bulut klasorune actigi tarama listeleri getirir (dosya icerigi asla). Mantiksal (bulut) boyut ayrica tutulur.

Kural: Arka planda calisan tarayici, bulut (File Provider) iceriklerini indirtmemeli; klasor listesini okumak bile indirme tetikleyebilir.

## [2026-12-11] Acilista klasor klasor izin pencereleri (Tam Disk Erisimi yerine)

Sebep: `tauri-plugin-macos-permissions` FDA kontrolu icin `~/Library/Containers/com.apple.stocks` okuyor. macOS 15+ bunun icin "baska uygulamalarin verileri" onayi soruyor; kullanici Izin Ver deyince kontrol FDA var saniyor, dizinleme diski taramaya basliyor ve her korumali klasor (Masaustu, Belgeler, Indirilenler, iCloud...) ayri pencere aciyor. Ayrica ad-hoc imza (designated requirement = cdhash) her derlemede TCC izinlerini sifirliyor.

Cozum: Kendi `check_full_disk_access` komutu yalniz FDA ile acilan ve onay penceresi cikaramayan yollari dener (`/Library/Application Support/com.apple.TCC/TCC.db`, `~/Library/Safari`). Boyut/Uygulamalar sekmeleri FDA kesinlesmeden diske dokunmaz; pencere odaga donunce izin yeniden kontrol edilir.

Kural: Izin kontrolu, kendisi baska bir izin penceresi tetikleyebilecek veya baska bir izinle saglanabilecek bir yolu yoklamamali.

## [2026-12-11] Tam Disk Erisimi verildigi halde "klasor okunamadi — Tam Disk Erisimi verin" uyarisi

Sebep: Boyut taramasi `open()` basarisiz olan her klasoru (hata turune bakmadan) okunamadi sayiyor, uyari da izin durumuna bakmadan hep Tam Disk Erisimi istiyordu. Olcum (izinsiz kabuk, `/`): 625 EPERM (TCC, izinle acilir) + 215 EACCES (root'a ait 0700 klasorler: `/private/var/run/mds`, `/private/var/folders/zz/...`). Izinli uygulamada kalan 282 klasor root/SIP korumali; izin bunlari acamaz. Ust klasorlerde kilit, alttaki herhangi bir okunamayan klasor yuzunden (`unreadableCount > 0`) cikiyordu; `title` ipucu WKWebView'da guvenilir gorunmedi.

Cozum: Tarama her okunamayan klasorun errno'sunu saklar (snapshot v2). Not tiklaninca klasorler nedenine gore (yalniz sahibi / macOS korumali / artik yok / diger) sahip ve izinleriyle listelenir. Kilit yalniz kendisi okunamayan klasorde gorunur.

Kural: Bir sorun icin kullaniciya cozum oneren uyari, o cozumun gercekten durumu degistirip degistirmeyecegini (izin zaten var mi, hata turu ne) kontrol etmeli.

## [2026-11-28] Cmd+Backspace dosyayi Cop'e tasimiyordu

Sebep: Kisayol yalniz sag tik menusundeki ogenin `accelerator` etiketi olarak yazilmisti. Acilir (popup) menu hizlandiricilari global kisayol kaydetmez; `useAppHotkeys` icinde karsiligi yoktu.

Cozum: Cop/Hemen Sil akisi `useFileDeletion`'a tasindi (onay + islem kaydi + tek diyalog kilidi). `useAppHotkeys` Cmd+Backspace -> Cop, Cmd+Option+Backspace -> `delete_permanently` (yalniz klavye, Finder gibi; menude yok). Backend ayni yol dogrulamasini kullanir, symlink'leri izlemez, her ogeyi ayri loglar.

Kural: Menude gosterilen her `accelerator` icin klavye isleyicisinde karsilik ve test olmali; etiket kisayol degildir.

## [2026-11-28] Canli yenileme yazilarak yapilan aramalarda hic calismiyordu

Sebep: `queueSearchParams` icindeki debounce zamanlayicisi calistiktan sonra `debounceTimerRef` null'lanmiyordu. Canli yenileme dolu ref'i "kullanici hala yaziyor" sayip kendini sonsuza dek erteledi. Testler yalniz `immediate: true` yolunu denedigi icin yakalanmadi; kurulu uygulamada kullanici testinde ortaya cikti.

Cozum: Zamanlayici geri cagrisinin basinda ref null'lanir; debounce'lu arama + FS olayi icin test eklendi.

Kural: "Bekleyen is var mi" sinyali olarak kullanilan timer ref'i, timer ateslenince de temizlenmeli. Yeni ozellik testleri kullanicinin gercek giris yolunu (yazma/debounce) kapsamali.

## [2026-11-27] Arama sonuclari dosya sistemi degisince yenilenmiyordu

Sebep: Backend FSEvents ile indeksi guncelleyip `fs_events_batch` yayinliyordu, fakat frontend bu olayi yalniz Olaylar sekmesinde kullaniyordu; aktif sorgu yeniden calistirilmiyordu. Ayrica her sonuc degisimi secimi siliyor ve listeyi basa kaydiriyordu.

Cozum: `useFileSearch` FS olaylarini 250 ms gecikmeli, en fazla saniyede bir sessiz yenilemeye birlestirir (bos sorgu/tum indeks haric, pencere gizliyken ertelenir). `viewResetVersion` yalniz kullanici aramasinda artar; secim slab kimligiyle yeni satirlara tasinir.

Kural: Sonuc kumesini degistiren her arka plan kaynagi kullanici aramasindan ayri bir surum sayaci kullanmali; "veri degisti" ile "gorunum sifirlansin" ayni sayac olmamali.

## [2026-11-27] Sonuc listesinde fareyle dikdortgen secim yoktu

Sebep: Liste icin marquee secimi hic uygulanmamisti; ustelik satirin tamami `draggable` oldugu icin her surukleme yerel dosya suruklemesine donusuyordu.

Cozum: `useMarqueeSelection` eklendi (icerik koordinatlarinda, otomatik kaydirmali, Cmd/Shift ile ekleyerek). Dosya suruklemesi yalniz ad/ikon hucresinden baslar (Finder liste gorunumu davranisi).

Kural: Sanal listede secim geometrisi DOM satirlarindan degil `scrollTop + clientY` icerik koordinatindan hesaplanmali; gorunmeyen satirlar da kapsanir.

## [2026-11-27] Yuklenmemis satirlar secimin yol listesine girmiyordu

Sebep: `selectedPaths` yalniz satir onbellegindeki (gorunur/yuklenmis) ogeleri cozuyordu. Shift ile genis aralik secilince Cop Kutusuna Tasi/Kopyala secimin yalniz bir kismina uygulaniyordu ve onay metnindeki sayi eksik gorunuyordu.

Cozum: Onbellekte olmayan secili satirlarin yolu `get_nodes_info` (`includeIcons: false`) ile ayrica cozulur.

Kural: Toplu dosya islemi yapan her yol listesi sanal listenin onbellegine bagli olmamali.

## [2026-11-27] Frontend testleri Node 26'da toplu basarisiz oldu

Sebep: Node 25+ global `localStorage` tanimliyor; `--localstorage-file` olmadan kullanilamaz ve jsdom Storage'ini golgeliyor (68 test). Ayrica App context-menu testindeki `mockReturnValueOnce` yeniden render'da `undefined` donduruyordu (4 yakalanmamis hata).

Cozum: `vite.config.ts` test `execArgv`'ye Node 22+ icin `--no-experimental-webstorage` eklendi; mock arity'ye gore donen `mockImplementation` yapildi. `tauriEventRuntime` Tauri disinda `getCurrentWindow()` senkron hatasiyla init'i reddetmiyor.

Kural: Node major surumu degisince once test altyapisini dogrula; toplu localStorage hatasini uygulama hatasi sanma.

## [2026-11-27] Boyut motoru arka planda tekrarlayan yuksek CPU kullandi

Sebep: Canli process sample `folder-size-worker -> process_pending -> scan_tree` ve getattrlistbulk okumalarini gosterdi. Motor 1,5 saniyelik dongude sekme/odak kontrolu olmadan calisiyordu; olculen kisa sureli CPU %555,9'a ulasti.

Cozum: Boyut sekmesi secimi native tarafa aktarildi. Sekme degisince aninda, odak kaybindan 15 saniye sonra tam ve artimli taramalar iptal edilir. Bekleyen olaylar korunur/sinirli kuyruga birlestirilir; tarama sadece izinli durumda devam eder. Eski snapshot acilista otomatik tarama baslatmaz.

Kural: Boyut motorunun calisma izni frontend gorunumunden ve native odaktan birlikte belirlenmeli; devam eden dosya okumalarinda da iptal kontrolu bulunmali. Dosya arama indeksinin ayri arka plan isi bu kuralla kapatilmaz.

## [2026-11-20] EminSet kurulumunda release makro kitapliklari yuklenemedi

Sebep: macOS linker/dyld, release proc-macro dylib dosyalarini `mis-aligned LINKEDIT string pool` nedeniyle reddetti; ardindan serde/phf/zerofrom icin crate bulunamadi hatalari goruldu. Paket bazli onbellek temizligi yeterli olmadi.

Cozum: Release yeniden `CARGO_PROFILE_RELEASE_STRIP=none npm run tauri build` ile derlendi. Uygulamanin uretim kaynak kodu degistirilmedi.

Kural: Bu makinede ayni linker hatasi tekrar ederse derleme profilindeki strip islemini kapatarak derle; eksik crate mesajini tek basina bagimlilik eksikligi sayma.

Ek dogrulama: 60 native ve 16 folder-size testi gecti. Frontend 342 test assertion'i gecti fakat App context-menu mock'undan 4 yakalanmamis TypeError kaydedildi; frontend kosusu temiz basari degildir. TypeScript kontrolu ayrica gecti.

## [2026-11-20] Kopya analizi testleri paralel generation sayacinda cakisti

Sebep: Paralel Rust testinde `full_hash_never_reads_past_the_remaining_budget`, baska bir testin ortak DUPLICATE_SCAN_GENERATION sayacini degistirmesi nedeniyle BudgetExceeded yerine Cancelled gordu.

Cozum: Ayni hedef test yalitilmis kosuda ve tum 57 test `--test-threads=1` ile gecti. Bu turda uretim/test kodu degistirilmedi; kalici test izolasyonu duzeltmesi henuz yapilmadi.

Kural: Devir/yayin dogrulamasinda sirali Rust komutunu ve paralel kosu sinirlamasini birlikte raporla; tek test gecisini paralel testlerin tam basarisi gibi sunma.

## [2026-11-01] WebKit GPU sureci kapandiktan sonra arayuz siyah kaldi

Sebep: macOS unified log 01:32-01:41 arasinda tekrarlayan GPUProcess Unresponsive ve GPUProcessCrashedTooManyTimes nedeniyle WebContent PID 1552'nin kapatildigini gosterdi. Ana surec acik kaldi; mevcut uygulamada arayuz saglik kontrolu/kurtarma yoktu. Onceki CPU artisinin ilk tetikleyicisi kayitlardan belirlenemedi.

Cozum: Gorunur pencerede native taraftan 15 saniyelik DOM/IPC kontrolu; 60 saniye yanitsizlikta WebView reload; 10 dakikada en fazla 3 deneme. Gizli/kucultulmus pencerede kurtarma yapilmaz. Saglik olaylari sinirli boyutlu loga kaydedilir. Kaybolan arama IPC alicisi arka plan indeksini panikletmez.

Kural: WebContent sureci ana uygulamadan bagimsiz sonlanabilir; native saglik kontrolu, sinirli kurtarma ve kayit tutulmali. GPU kilitlenmesinin ilk nedeni ile kurtarma eksikligi birbirinden ayri raporlanmali.

## [2026-08-28] Tauri target dizininde tasima oncesi mutlak yol kaldi

Sebep: Repo `.graphify/repos/...` yolundan `dev/cardinal` yoluna tasindiktan sonra Tauri'nin uretilmis izin dosyalari eski mutlak yolu isaret etmeye devam etti.

Cozum: `cargo clean --manifest-path src-tauri/Cargo.toml` ile yalniz yeniden uretilebilir Rust derleme onbellegi temizlendi ve test yeni konumda bastan derlendi.

Kural: Tauri reposu tasindiktan sonra ilk Rust derlemesinden once eski `target` ciktilarini bayat kopya olarak kabul et ve tam manifest yoluyla `cargo clean` calistir.

## [2026-08-28] Darwin getattrlist C probunda bildirim eksikti

Sebep: Ilk APFS klon probu `<sys/attr.h>` ekledi ancak `getattrlist` bildiriminin bulundugu `<unistd.h>` basligini eklemedi.

Cozum: Proba `<unistd.h>` eklendi; gercek APFS klonu ile tam kopya farkli clone-id ve paylasim bayraklariyla dogrulandi.

Kural: Darwin `getattrlist` problarinda hem `<sys/attr.h>` hem `<unistd.h>` ekle; derleme hatasini ozelligin desteklenmedigi seklinde yorumlama.

## [2026-08-27] Gitleaks icin Go calistiricisi sistemde yoktu

Sebep: Git gecmisi gizli bilgi taramasi icin `go run ...gitleaks` denendi ancak sistemde `go` komutu kurulu degildi.

Cozum: Gitleaks'in resmi GitHub surumunun macOS arm64 paketi `/private/tmp` altina indirildi, yayinlanan SHA-256 listesiyle dogrulandi ve depo/gecmis taramasi gecici binary ile tamamlandi.

Kural: Guvenlik tarayicisi sistemde yoksa kalici kurulum yapmadan once resmi imzali/checksum'li gecici binary yolunu kullan; gizli eslesme degerlerini loglama.

## [2026-08-26] Iptal edilen tarama noop indeksle devam etti

Sebep: Duraklatma aktif taramayi iptal etti ancak devam etme akisi bos `SearchCache::noop` uzerinde yalnizca FSEvents watcher baslatiyordu.

Cozum: Paylasilan `rebuild_required` durumu eklendi; iptal edilen ilk/config taramasi ve FSEvents gecmis kaybi devam etmede zorunlu tam rebuild tetikliyor.

Kural: Uzun bir indeks kurulumunu iptal eden kontrol, devam etme yolunda eksik snapshot'i otomatik ve tam olarak yeniden kurmali.

## [2026-08-26] Sort comparator calisirken iptal nedeniyle degisti

Sebep: Metadata sort comparator'i her karsilastirmada generation okuyup iptalden sonra `Equal` donuyordu; bu, sort algoritmasinin total-order sozlesmesini bozuyordu.

Cozum: Sabit comparator kullanan chunk sort ve kontrollu merge uygulandi; iptal yalnizca chunk/merge sinirlarinda kontrol ediliyor ve sonraki siralama regresyon testi eklendi.

Kural: Iptal kontrolu comparator sonucunu ayni sort calismasi icinde degistirmemeli; kontrol algoritmanin guvenli safha sinirlarinda yapilmali.

## [2026-08-26] Favori toplu ekleme ayni yolu iki kez kaydetti

Sebep: Toplu eklemede bilinen yollar kumesi yalnizca onceki state'ten olusturuldu; ayni batch icindeki ilk yeni yol kumeye eklenmedigi icin yinelenen ikinci yol da kabul edildi.

Cozum: Batch tek geciste islenirken kabul edilen her yolu ayni anda bilinen yollar kumesine ekledim ve regresyon testini yesile cevirdim.

Kural: React state batch islemlerinde deduplikasyon kumesini yalnizca onceki state'ten degil, ayni geciste kabul edilen kayitlarla da guncelle.

## [2026-08-26] Globstar workspace testi tek seferlik siralama farkiyla dustu

Sebep: `search-cache` icindeki `test_globstar_dedup_trailing_expansion` tam workspace kosusunda ebeveyn `a` girdisini bir kez fazladan dondurdu; ayni hedef test arka arkaya iki kez yalitilmis kosuda gecti. Degisiklikler `search-cache` koduna dokunmuyordu.

Cozum: Hedef testi `--exact` ile iki kez yeniden calistirip gecici/testler-arasi durum oldugunu ayirdim; Cardinal'in 46 Rust testi ayrica gecti.

Kural: Tam workspace kosusunda tek arama testi duserse once ayni testi `-p search-cache --lib <tam_ad> -- --exact` ile iki kez dogrula; yalitilmis kosu da duserse urun hatasi olarak ele al.

## [2026-08-22] Vitest filtresinde proje yolu tekrarlandi

Tekrar: 3 (2026-08-28, `cardinal/` calisma dizininde kaynak okuma yoluna yeniden `cardinal/src/...` verildi.)

Sebep: Calisma dizini `cardinal/` iken test filtresine `cardinal/src/...` verildi.

Cozum: Bu dizinden `npm test -- --run src/hooks/__tests__/useRemoteSort.test.ts` kullan.

Kural: Test dosyasi filtresini her zaman test komutunun `workdir` degerine gore yaz.

## [2026-08-22] Cargo fmt manifest yolu iki kez yazildi

Tekrar: 3 (2026-08-27, `cardinal/` calisma dizininde manifest yolu `cardinal/src-tauri/...` olarak tekrar yazildi.)

Sebep: Calisma dizini zaten `cardinal/src-tauri` iken manifest yolu tekrar `cardinal/src-tauri/Cargo.toml` verildi.

Cozum: Bu dizinden `cargo fmt --manifest-path Cargo.toml` kullan.

Kural: Mutlak veya goreli manifest yolu vermeden once komutun `workdir` degerini hesaba kat.

## [2026-08-22] Cargo PATH icinde bulunamadi

Sebep: Masaustu Codex kabugunun PATH degeri kullanicinin Rust arac dizinini icermiyor.

Cozum: Bilinen kurulum yollarinda da Rust bulunmadigi icin resmi Rustup arac zincirini kur, sonra repo tarafindan sabitlenen toolchain'i yukle.

Kural: Rust testlerinden once `command -v cargo` ve bilinen kurulum yollarini dogrula; eksik arac hatasini test RED kaniti sayma.

## [2026-08-22] Graphify headless extract API anahtari istedi

Sebep: Kurulu `graphify extract` komutu kod agirlikli kapsamda bile semantic backend anahtari olmadan baslamiyor.

Cozum: Yalnizca kod mimarisi gereken durumda Graphify'nin deterministik AST `extract` API'sini dogrudan kullan ve semantic adimi atla.

Kural: API anahtari bulunmayan yerel kod depolarinda once AST-only hizli yolu kullan.

## [2026-08-22] Graphify yol argumani alt komut sanildi

Sebep: Kurulu Graphify CLI yol tabanli dogrudan calistirma yerine `extract <path>` alt komutunu bekliyor.

Cozum: Headless kod analizi icin `graphify extract <path> --out <dir>` kullan.

Kural: Kurulu Graphify surumunun `--help` ciktisini kontrol etmeden skill dokumanindaki eski dogrudan yol sozdizimini kullanma.

## [2026-08-22] Graphify sistem Python modülü bulunamadı

Sebep: `graphify` CLI ayrı bir `uv tool` ortamında kurulu olmasına rağmen ilk tespit komutu sistem `python3` yorumlayıcısıyla çalıştırıldı.

Çözüm: Graphify yorumlayıcısını `uv tool run graphifyy python` ile çözüp sonraki komutlarda `graphify-out/.graphify_python` üzerinden kullan.

Kural: Graphify Python API çağrılarında sistem `python3` varsayma; skill'in yorumlayıcı çözümleme adımını önce çalıştır.
## [2026-08-22] Node 26 deneysel localStorage jsdom ortamını ezdi
Sebep: Node v26'nın deneysel global Web Storage uygulaması, Vitest/jsdom içindeki `window.localStorage` yerine dosya yolu verilmemiş bir depolama nesnesi sundu.
Çözüm: Testleri `NODE_OPTIONS=--no-experimental-webstorage` ile çalıştırarak jsdom'un kendi localStorage uygulamasını kullandım.
Kural: Node 26 üzerinde jsdom tabanlı Cardinal testlerinde bu ortam seçeneğini kullan; uygulama hatası sanıp test kodunu değiştirme.
## [2026-08-28] Birden fazla remote tek git fetch komutunda ref gibi yorumlandi
Sebep: `git fetch --prune upstream origin` komutunda `origin`, ikinci remote yerine `upstream` uzerindeki ref adi olarak yorumlandi.
Cozum: Her remote ayri `git fetch --prune <remote>` komutuyla guncellendi.
Kural: Birden fazla Git remote guncellenecekse remote basina ayri fetch calistir.
## [2026-09-07] Native baglam menusundeki Cop onayi sessizce calismadi

Sebep: Native Tauri baglam menusu aksiyonu, WebView `window.confirm` cagrisini menu henuz kapanmadan eszamanli calistiriyordu; macOS onay penceresini gostermedi ve silme komutuna hic ulasilmadi.

Cozum: Onay ve `move_to_trash` akisi bir sonraki event-loop turuna ertelendi; gecikmeyi zorunlu kilan regresyon testi eklendi. Paketlenmis yeni imza macOS Tam Disk Erisimi yeniden verilmeden dosya listesini acmadigi icin fix sonrasi gercek UI silme kaniti henuz tamamlanmadi.

Kural: Native menu callback'lerinden WebView modal API'lerini ayni call stack icinde acma; menu kapandiktan sonraki event-loop turuna ertele ve gercek paketlenmis uygulamada dogrula.
