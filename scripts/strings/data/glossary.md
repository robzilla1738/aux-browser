# Aux translation glossary (native Chromium & launch locales)

Launch locales (26 non-English native Chromium locales):
- **Original 9:** `es`, `fr`, `de`, `pt-BR`, `it`, `ja`, `ko`, `zh-CN`, `zh-TW`
- **Tier 0 (regional native Chromium):** `es-419` (Latin American Spanish), `pt-PT` (European Portuguese)
- **Tier 1 (LTR):** `ru`, `tr`, `pl`, `nl`
- **Tier 2 (LTR):** `vi`, `id`, `uk`, `sv`, `da`, `nb` (Chromium `.grd` `lang="no"` / `*_no.xtb`), `fi`, `th`, `cs`
- **Tier 3 (RTL):** `ar`, `he` (Chromium upstream `.xtb` `*_iw.xtb` with `lang="he"`, `aux_library/he.xtb`)

Every Aux translation (native `.xtb` entries, the reworded Chromium/Chrome strings, the extension catalog, and daemon tables) uses these terms. When a term is not listed, use the word Chromium already uses for the same concept in that locale's `.xtb` (for example `chrome/app/resources/generated_resources_<locale>.xtb`).

## Rules

- **Never translate:** Aux, Aux Code, Aux CLI, Aux Daemon, Little Aux, Ghost (feature name), Peek (feature name), Lasso, Remix, Remote Control, Muse, Duet, Chromium, Finder, macOS, URL, ID, MCP, API, CLI, JSON, keyboard symbols (⌘, ⌥, ⇧, ⌃, ↩). "Chrome Web Store" keeps Chromium's localized form (ja "Chrome ウェブストア", zh-CN "Chrome 应用商店"). "emoji" may use the locale's common word (ja 絵文字, ko 이모티콘).
- **Placeholders** (`<ph name="…"/>` empty elements in `.xtb`, `$1` in Chromium `.grd`, `{name}` in the extension catalog) stay exactly as in English, in whatever position the language needs. Preserve ICU plural syntax (`{COUNT, plural, ...}`) with locale-appropriate CLDR categories (`ar`: 6 forms; `ru`/`uk`/`pl`/`cs`: `one`/`few`/`many`/`other`; `he`: `one`/`two`/`other`; `vi`/`id`/`th`: `other`).
- **Tone:** match Chromium's own tone in each locale. Short labels, no exclamation marks except where English has one.
  - `es`, `es-419`, `pt-BR`, `it`: sentence case; informal address in `es`/`es-419` (`tú`) and `pt-BR` (`você`), as Chromium does; `it` uses the informal *tu*-style imperative ("Riprova").
  - `pt-PT`: polite `você` / 3rd-person imperative (`Inicie sessão`, `Guarde`, `Escolha`, `Tente novamente`), sentence case; European Portuguese vocabulary (`separador`, `ficheiro`, `definições`, `marcador`, `transferências`, `ecrã`, `utilizador`, `afixar`/`desafixar`, `navegação anónima`, `guardar`, `eliminar`).
  - `fr`: *vous*; sentence case; a no-break space (U+00A0) before `? ! : ;` and inside `« »`.
  - `de`: *du*, as Chromium de does (871 "du" vs 18 "Sie" in `generated_resources_de.xtb`); nouns capitalized; compound nouns joined ("Aux-Einstellungen").
  - `ja`: labels in plain noun/verb form ("タブを閉じる"); sentences in です/ます.
  - `ko`: labels as nouns/verbs ("탭 닫기"); sentences in 합니다/하세요 style.
  - `zh-CN`, `zh-TW`: no spaces between CJK characters; one space between CJK text and Latin words or numbers ("在 Aux 中打开"), as Chromium does.
  - `ru`: polite `вы` (lowercase), sentence case, `« »`; `Aux` indeclinable masculine; **`о` → `об` before `Aux`** (`Об Aux`, never `О Aux`); `найдено` (no `ё`).
  - `tr`: polite `siz`, sentence case, `“ ”`; consonant & vowel harmony **`Aux'ta`**, **`Aux'tan`**, **`Aux'taki`** (never `Aux'da`/`Aux'dan`/`Aux'daki`), `Aux'u`, `Aux'un`, `Aux'a`, `Aux'la`.
  - `pl`: direct imperative / friendly `ty`, sentence case, `„ ”`; `Aux` indeclinable (`w Aux`, `ustawienia Aux`).
  - `nl`: informal `je`/`jij`, sentence case, `‘ ’`/`“ ”`; hyphenated compounds (`Aux-instellingen`), genitive `Aux'`; `Pop out` = `Loskoppelen`, `Unpin` = `Losmaken`.
  - `vi`: friendly `bạn`, sentence case, `“ ”`; keep `Aux` in Latin script (`trong Aux`).
  - `id`: polite `Anda`, sentence case, `“ ”`; match Chromium Indonesian (`Setelan`, `Histori`, `Download`, `Bookmark`, `Tab`, `Jendela`).
  - `uk`: polite `ви` (lowercase), sentence case, `« »`; `Aux` indeclinable; **`у`/`в` euphony: `в Aux` / `В Aux`** before vowel `A` (never `у Aux` except directly after `в`/`ф`).
  - `sv`: informal `du`, sentence case, `” ”`; hyphenated compounds (`Aux-inställningar`), **no `-s` genitive** (`Aux inställningar`, never `Auxs`).
  - `da`: informal `du`, sentence case, `“ ”`; hyphenated compounds (`Aux-indstillinger`), apostrophe genitive `Aux'`; `Pop out` = `Frigør`, `Unpin` = `Løsn`.
  - `nb`: informal `du`, sentence case, `« »`; strictly Bokmål; hyphenated compounds (`Aux-innstillinger`), apostrophe genitive `Aux'`.
  - `fi`: informal `sinä` / imperative, sentence case, `” ”`; foreign `-x` stem inflection (`Auxin`, `Auxissa`, `Auxiin`, `Auxista`, `Auxia`, `Auxilla`, `Auxille`, `Auxilta`, `Auxiksi`, compounds `Aux-`); `Pop out` = `Irrota`, `Unpin` = `Poista kiinnitys`.
  - `th`: polite neutral Thai without gendered final particles (`ครับ`/`ค่ะ`), `“ ”`; one space before and after Latin words/numbers (`เปิดใน Aux`, `1 นาที`).
  - `cs`: polite `vy` (lowercase), sentence case, `„ “`; masculine inanimate `-x` declension (`Aux`, `Auxu`, `Auxem`).
  - `ar` (RTL): Modern Standard Arabic (`أنت`), `« »`/`“ ”`, Arabic comma `،` and question mark `؟`, Western digits `0–9`, logical text order, all 6 ICU plural forms.
  - `he` (RTL): neutral/impersonal Hebrew or concise imperative on buttons, `״ ״`/`“ ”`, logical text order; inseparable prefixes attach to `Aux` with a hyphen (**`ב-Aux`**, **`ל-Aux`**, **`מ-Aux`**, **`ש-Aux`**, **`ו-Aux`**).
- **Ellipsis:** keep a trailing "…" where English has one (it signals a dialog follows).
- **Menu labels:** sentence case for European/Slavic languages even when English uses Title Case ("Show All Downloads" → "Mostrar todas las descargas").

## Terms (Original 9)

| English | es | fr | de | pt-BR | it | ja | ko | zh-CN | zh-TW |
|---|---|---|---|---|---|---|---|---|---|
| Aux | Aux | Aux | Aux | Aux | Aux | Aux | Aux | Aux | Aux |
| Space (Arc-style tab workspace) | Espacio | Espace | Bereich | Espaço | Spazio | スペース | 스페이스 | 空间 | 空間 |
| Spaces | Espacios | Espaces | Bereiche | Espaços | Spazi | スペース | 스페이스 | 空间 | 空間 |
| Peek (floating link preview) | Peek | Peek | Peek | Peek | Peek | Peek | Peek | Peek | Peek |
| Quick Window (Little Arc-style window) | Ventana rápida | Fenêtre rapide | Schnellfenster | Janela rápida | Finestra rapida | クイック ウィンドウ | 빠른 창 | 快速窗口 | 快速視窗 |
| Little Arc-style bar (the Quick Window's toolbar) | barra de la ventana rápida | barre de la fenêtre rapide | Schnellfenster-Leiste | barra da janela rápida | barra della finestra rapida | クイック ウィンドウのバー | 빠른 창 막대 | 快速窗口栏 | 快速視窗列 |
| Pins (section of tabs pinned to all Spaces) | Fijados | Épinglés | Angeheftet | Fixados | Fissati | 固定済み | 고정됨 | 已固定 | 已固定 |
| Pin / Unpin (verb) | Fijar / No fijar | Épingler / Retirer l'épingle | Anheften / Loslösen | Fixar / Desafixar | Fissa / Sblocca | 固定 / 固定を解除 | 고정 / 고정 해제 | 固定 / 取消固定 | 固定 / 取消固定 |
| Tidy (AI tab organization) | Ordenar | Ranger | Aufräumen | Organizar | Riordina | 整理 | 정리 | 整理 | 整理 |
| Ask Aux | Preguntar a Aux | Demander à Aux | Aux fragen | Perguntar ao Aux | Chiedi ad Aux | Aux に質問 | Aux에게 묻기 | 询问 Aux | 詢問 Aux |
| Chat (noun) | chat | discussion | Chat | conversa | chat | チャット | 채팅 | 对话 | 對話 |
| Chats | Chats | Discussions | Chats | Conversas | Chat | チャット | 채팅 | 对话 | 對話 |
| New Chat | Nuevo chat | Nouvelle discussion | Neuer Chat | Nova conversa | Nuova chat | 新しいチャット | 새 채팅 | 新对话 | 新對話 |
| Agent (AI agent) | agente | agent | Agent | agente | agente | エージェント | 에이전트 | 智能体 | 代理程式 |
| Agent tabs | Pestañas del agente | Onglets de l'agent | Agent-Tabs | Guias do agente | Schede dell'agente | エージェントのタブ | 에이전트 탭 | 智能体标签页 | 代理程式分頁 |
| Task | tarea | tâche | Aufgabe | tarefa | attività | タスク | 작업 | 任务 | 任務 |
| Approve / Deny | Aprobar / Denegar | Approuver / Refuser | Genehmigen / Ablehnen | Aprovar / Negar | Approva / Nega | 承認 / 拒否 | 승인 / 거부 | 批准 / 拒绝 | 核准 / 拒絕 |
| Routine | rutina | routine | Routine | rotina | routine | ルーティン | 루틴 | 例行任务 | 例行任務 |
| Skill | habilidad | compétence | Skill | habilidade | competenza | スキル | 스킬 | 技能 | 技能 |
| Library | Biblioteca | Bibliothèque | Bibliothek | Biblioteca | Libreria | ライブラリ | 라이브러리 | 资料库 | 資料庫 |
| Command bar ("Search commands, tabs…") | barra de comandos | barre de commandes | Befehlsleiste | barra de comandos | barra dei comandi | コマンドバー | 명령어 표시줄 | 命令栏 | 指令列 |
| Sidebar | barra lateral | barre latérale | Seitenleiste | barra lateral | barra laterale | サイドバー | 사이드바 | 侧边栏 | 側邊欄 |
| Tab | pestaña | onglet | Tab | guia | scheda | タブ | 탭 | 标签页 | 分頁 |
| Window | ventana | fenêtre | Fenster | janela | finestra | ウィンドウ | 창 | 窗口 | 視窗 |
| Incognito window | ventana de incógnito | fenêtre de navigation privée | Inkognitofenster | janela anônima | finestra di navigazione in incognito | シークレット ウィンドウ | 시크릿 창 | 无痕式窗口 | 無痕式視窗 |
| Split view | vista dividida | vue fractionnée | geteilte Ansicht | visualização dividida | visualizzazione divisa | 分割ビュー | 분할 보기 | 拆分视图 | 分割檢視畫面 |
| Bookmark | marcador | favori | Lesezeichen | favorito | preferito | ブックマーク | 북마크 | 书签 | 書籤 |
| Folder | carpeta | dossier | Ordner | pasta | cartella | フォルダ | 폴더 | 文件夹 | 資料夾 |
| Archive (verb) | Archivar | Archiver | Archivieren | Arquivar | Archivia | アーカイブ | 보관 | 归档 | 封存 |
| Profile | perfil | profil | Profil | perfil | profilo | プロフィール | 프로필 | 个人资料 | 設定檔 |
| Settings | Configuración | Paramètres | Einstellungen | Configurações | Impostazioni | 設定 | 설정 | 设置 | 設定 |
| Downloads | Descargas | Téléchargements | Downloads | Downloads | Download | ダウンロード | 다운로드 | 下载内容 | 下載項目 |
| History | Historial | Historique | Verlauf | Histórico | Cronologia | 履歴 | 방문 기록 | 历史记录 | 歷史記錄 |
| Extensions | Extensiones | Extensions | Erweiterungen | Extensões | Estensioni | 拡張機能 | 확장 프로그램 | 扩展程序 | 擴充功能 |
| Provider (AI model provider) | proveedor | fournisseur | Anbieter | provedor | provider | プロバイダ | 제공업체 | 提供商 | 供應商 |
| API key | clave de API | clé API | API-Schlüssel | chave de API | chiave API | API キー | API 키 | API 密钥 | API 金鑰 |
| Sign in / Sign out | Iniciar sesión / Cerrar sesión | Se connecter / Se déconnecter | Anmelden / Abmelden | Fazer login / Sair | Accedi / Esci | ログイン / ログアウト | 로그인 / 로그아웃 | 登录 / 退出 | 登入 / 登出 |

## Terms (Tier 1 & Tier 2a: `ru`, `tr`, `pl`, `nl`, `vi`, `id`, `uk`)

| English | ru | tr | pl | nl | vi | id | uk |
|---|---|---|---|---|---|---|---|
| Space / Spaces | Пространство / Пространства | Alan / Alanlar | Przestrzeń / Przestrzenie | Ruimte / Ruimtes | Không gian | Ruang | Простір / Простори |
| Routine / Routines | Рутина / Рутины | Rutin / Rutinler | Rutyna / Rutyny | Routine / Routines | Quy trình định kỳ | Rutinitas | Рутина / Рутини |
| skill / Skills | навык / Навыки | beceri / Beceriler | umiejętność / Umiejętności | vaardigheid / Vaardigheden | kỹ năng / Kỹ năng | keahlian / Keahlian | навичка / Навички |
| agent / Agent | агент / Агент | ajan / Ajan | agent / Agent | agent / Agent | tác nhân / Tác nhân | agen / Agen | агент / Агент |
| chat / New Chat | чат / Новый чат | sohbet / Yeni sohbet | czat / Nowy czat | chat / Nieuwe chat | cuộc trò chuyện / Cuộc trò chuyện mới | obrolan / Obrolan baru | чат / Новий чат |
| Project / Projects | Проект / Проекты | Proje / Projeler | Projekt / Projekty | Project / Projecten | Dự án | Proyek | Проєкт / Проєкти |
| Memory | Память | Bellek | Pamięć | Geheugen | Bộ nhớ | Memori | Пам’ять |
| Live folder / Live folders | Живая папка / Живые папки | Canlı klasör / Canlı klasörler | Aktywny folder / Aktywne foldery | Live-map / Live-mappen | Thư mục động | Folder aktif | Жива папка / Живі папки |
| Ghost / Ghost tab | Ghost / Вкладка Ghost | Ghost / Ghost sekmesi | Ghost / Karta Ghost | Ghost / Ghost-tabblad | Ghost / Thẻ Ghost | Ghost / Tab Ghost | Ghost / Вкладка Ghost |
| Quick Window | Быстрое окно | Hızlı pencere | Szybkie okno | Snel venster | Cửa sổ nhanh | Jendela cepat | Швидке вікно |
| Ask Aux | Спросить Aux | Aux'a sor | Zapytaj Aux | Vraag het Aux | Hỏi Aux | Tanya Aux | Запитати Aux |
| Library | Библиотека | Kitaplık | Biblioteka | Bibliotheek | Thư viện | Perpustakaan | Бібліотека |
| Settle / Settled | Завершить / Завершённые | Tamamla / Tamamlanan | Zakończ / Zakończone | Afronden / Afgerond | Hoàn tất / Đã hoàn tất | Selesaikan / Selesai | Завершити / Завершені |
| Snooze / Snoozed | Отложить / Отложенные | Ertele / Ertelenen | Odłóż / Odłożone | Uitstellen / Uitgesteld | Tạm ẩn / Đang tạm ẩn | Tunda / Ditunda | Відкласти / Відкладені |
| Pop out / Pop Out Element | Вынести / Вынести элемент | Ayrı pencerede aç / Öğeyi ayır | Oddziel / Oddziel element | Loskoppelen / Element loskoppelen | Tách ra / Tách phần tử | Lepaskan / Lepaskan elemen | Винести / Винести елемент |
| Smart Copy | Умное копирование | Akıllı kopyalama | Inteligentne kopiowanie | Slim kopiëren | Sao chép thông minh | Salin cerdas | Розумне копіювання |
| Since last visit | С прошлого визита | Son ziyaretten beri | Od ostatniej wizyty | Sinds laatste bezoek | Kể từ lần truy cập trước | Sejak kunjungan terakhir | З останнього візиту |
| Tidy | Навести порядок | Düzenle | Uporządkuj | Opruimen | Sắp xếp gọn | Rapikan | Упорядкувати |
| Pins / Pin / Unpin | Закреплённые / Закрепить / Открепить | Sabitlenenler / Sabitle / Sabitlemeyi kaldır | Przypięte / Przypnij / Odepnij | Vastgezet / Vastzetten / Losmaken | Đã ghim / Ghim / Bỏ ghim | Disematkan / Sematkan / Lepas sematan | Закріплені / Закріпити / Відкріпити |
| Split view / pane | Разделённый вид / панель | Bölünmüş görünüm / bölme | Podzielony widok / panel | Gesplitste weergave / deelvenster | Chế độ chia đôi / khung | Tampilan terpisah / panel | Розділений вигляд / панель |
| Command bar | Панель команд | Komut çubuğu | Pasek poleceń | Opdrachtbalk | Thanh lệnh | Bilah perintah | Панель команд |
| Sidebar | Боковая панель | Kenar çubuğu | Pasek boczny | Zijbalk | Thanh bên | Bilah samping | Бічна панель |
| Tab / Window | Вкладка / Окно | Sekme / Pencere | Karta / Okno | Tabblad / Venster | Thẻ / Cửa sổ | Tab / Jendela | Вкладка / Вікно |
| Incognito / Incognito window | Инкогнито / Окно инкогнито | Gizli / Gizli pencere | Incognito / Okno incognito | Incognito / Incognitovenster | Ẩn danh / Cửa sổ ẩn danh | Samaran / Jendela samaran | Анонімний режим / Анонімне вікно |
| Full access | Полный доступ | Tam erişim | Pełny dostęp | Volledige toegang | Toàn quyền truy cập | Akses penuh | Повний доступ |
| Settings | Настройки | Ayarlar | Ustawienia | Instellingen | Cài đặt | Setelan | Налаштування |
| Bookmarks / History / Downloads / Extensions | Закладки / История / Загрузки / Расширения | Yer işaretleri / Geçmiş / İndirilenler / Uzantılar | Zakładki / Historia / Pobrane / Rozszerzenia | Bladwijzers / Geschiedenis / Downloads / Extensies | Dấu trang / Lịch sử / Tệp đã tải xuống / Tiện ích | Bookmark / Histori / Download / Ekstensi | Закладки / Історія / Завантаження / Розширення |
| Folder | Папка | Klasör | Folder | Map | Thư mục | Folder | Папка |
| Approve / Deny | Одобрить / Отклонить | Onayla / Reddet | Zatwierdź / Odrzuć | Goedkeuren / Weigeren | Phê duyệt / Từ chối | Setujui / Tolak | Схвалити / Відхилити |
| Continue / Stop / Archive | Продолжить / Остановить / В архив | Devam et / Durdur / Arşivle | Kontynuuj / Zatrzymaj / Archiwizuj | Doorgaan / Stoppen / Archiveren | Tiếp tục / Dừng / Lưu trữ | Lanjutkan / Hentikan / Arsipkan | Продовжити / Зупинити / Архівувати |

## Terms (Tier 2b & Tier 3 RTL: `sv`, `da`, `nb`, `fi`, `th`, `cs`, `ar`, `he`)

| English | sv | da | nb | fi | th | cs | ar | he |
|---|---|---|---|---|---|---|---|---|
| Space / Spaces | Utrymme / Utrymmen | Område / Områder | Område / Områder | Tila / Tilat | พื้นที่ทำงาน *(short: พื้นที่)* | Prostor / Prostory | مساحة / مساحات | מרחב / מרחבים |
| Routine / Routines | Rutin / Rutiner | Rutine / Rutiner | Rutine / Rutiner | Rutiini / Rutiinit | กิจวัตร | Rutina / Rutiny | روتين / إجراءات روتينية | שגרה / שגרות |
| skill / Skills | färdighet / Färdigheter | færdighed / Færdigheder | ferdighet / Ferdigheter | taito / Taidot | ทักษะ | dovednost / Dovednosti | مهارة / مهارات | מיומנות / מיומנויות |
| agent / Agent | agent / Agent | agent / Agent | agent / Agent | agentti / Agentti | เอเจนต์ | agent / Agent | وكيل / الوكيل | סוכן / הסוכן |
| chat / New Chat | chatt / Ny chatt | chat / Ny chat | chat / Ny chat | keskustelu / Uusi keskustelu | แชต / แชตใหม่ | chat / Nový chat | محادثة / محادثة جديدة | צ׳אט / צ׳אט חדש |
| Project / Projects | Projekt / Projekt | Projekt / Projekter | Prosjekt / Prosjekter | Projekti / Projektit | โปรเจกต์ | Projekt / Projekty | مشروع / مشاريع | פרויקט / פרויקטים |
| Memory | Minne | Hukommelse | Minne | Muisti | หน่วยความจำ | Paměť | الذاكرة | זיכרון |
| Live folder / Live folders | Live-mapp / Live-mappar | Live-mappe / Live-mapper | Live-mappe / Live-mapper | Live-kansio / Live-kansiot | โฟลเดอร์อัปเดตสด | Živá složka / Živé složky | مجلد مباشر / مجلدات مباشرة | תיקייה חיה / תיקיות חיות |
| Ghost / Ghost tab | Ghost / Ghost-flik | Ghost / Ghost-fane | Ghost / Ghost-fane | Ghost / Ghost-välilehti | Ghost / แท็บ Ghost | Ghost / Karta Ghost | Ghost / علامة تبويب Ghost | Ghost / כרטיסיית Ghost |
| Quick Window | Snabbfönster | Hurtigvindue | Hurtigvindu | Pikaikkuna | หน้าต่างด่วน | Rychlé okno | نافذة سريعة | חלון מהיר |
| Ask Aux | Fråga Aux | Spørg Aux | Spør Aux | Kysy Auxilta | ถาม Aux | Zeptat se Auxu | اسأل Aux | שאל את Aux |
| Library | Bibliotek | Bibliotek | Bibliotek | Kirjasto | คลัง | Knihovna | المكتبة | ספרייה |
| Settle / Settled | Avsluta / Avslutade | Afslut / Afsluttede | Fullfør / Fullførte | Kuittaa / Kuitatut | ปิดจบ / เสร็จสิ้นแล้ว | Vyřídit / Vyřízené | إنهاء / منتهية | סיים / הושלמו |
| Snooze / Snoozed | Skjut upp / Uppskjutna | Udsæt / Udsatte | Utsett / Utsatte | Lykkää / Lykätyt | เลื่อนเตือน / เลื่อนไว้ | Odložit / Odložené | تأجيل / مؤجلة | נודניק *(or דחה)* / נדחו |
| Pop out / Pop Out Element | Frigör / Frigör element | Frigør / Frigør element | Frigjør / Frigjør element | Irrota / Irrota elementti | แยกหน้าต่าง / แยกองค์ประกอบ | Oddělit / Oddělit prvek | فصل / فصل عنصر | שלוף / שלוף רכיב |
| Smart Copy | Smart kopiering | Smart kopiering | Smart kopiering | Älykäs kopiointi | คัดลอกอัจฉริยะ | Chytré kopírování | نسخ ذكي | העתקה חכמה |
| Since last visit | Sedan senaste besöket | Siden sidste besøg | Siden forrige besøk | Viime käynnin jälkeen | ตั้งแต่ครั้งล่าสุดที่เข้าชม | Od poslední návštěvy | منذ آخر زيارة | מאז הביקור האחרון |
| Tidy | Ordna | Ryd op | Rydd opp | Järjestä | จัดระเบียบ | Uspořádat | ترتيب | סידור |
| Pins / Pin / Unpin | Fästa / Fäst / Lossa | Fastgjorte / Fastgør / Løsn | Festede / Fest / Løsne | Kiinnitetyt / Kiinnitä / Poista kiinnitys | ที่ปักหมุด / ปักหมุด / เลิกปักหมุด | Připnuté / Připnout / Odepnout | المثبّتة / تثبيت / إلغاء التثبيت | מוצמדות / הצמד / בטל הצמדה |
| Split view / pane | Delad vy / ruta | Opdelt visning / rude | Delt visning / rute | Jaettu näkymä / ruutu | มุมมองแยกหน้าจอ / บานหน้าต่าง | Rozdělené zobrazení / panel | عرض مقسّم / جزء | תצוגה מפוצלת / חלונית |
| Command bar | Kommandofält | Kommandolinje | Kommandolinje | Komentopalkki | แถบคำสั่ง | Příkazový řádek | شريط الأوامر | שורת פקודות |
| Sidebar | Sidofält | Sidepanel | Sidepanel | Sivupalkki | แถบด้านข้าง | Postranní panel | الشريط الجانبي | סרגל צד |
| Tab / Window | Flik / Fönster | Fane / Vindue | Fane / Vindu | Välilehti / Ikkuna | แท็บ / หน้าต่าง | Karta / Okno | علامة تبويب / نافذة | כרטיסייה / חלון |
| Incognito / Incognito window | Inkognito / Inkognitofönster | Inkognito / Inkognitovindue | Inkognito / Inkognitovindu | Incognito / Incognito-ikkuna | ไม่ระบุตัวตน / หน้าต่างไม่ระบุตัวตน | Anonymní / Anonymní okno | التصفح المتخفي / نافذة التصفح المتخفي | גלישה בסתר / חלון גלישה בסתר |
| Full access | Full åtkomst | Fuld adgang | Full tilgang | Täydet oikeudet | สิทธิ์เข้าถึงเต็มรูปแบบ | Plný přístup | وصول كامل | גישה מלאה |
| Settings | Inställningar | Indstillinger | Innstillinger | Asetukset | การตั้งค่า | Nastavení | الإعدادات | הגדרות |
| Bookmarks / History / Downloads / Extensions | Bokmärken / Historik / Nedladdningar / Tillägg | Bogmærker / Historik / Downloads / Udvidelser | Bokmerker / Logg / Nedlastinger / Utvidelser | Kirjanmerkit / Historia / Lataukset / Laajennukset | บุ๊กมาร์ก / ประวัติการเข้าชม / ดาวน์โหลด / ส่วนขยาย | Záložky / Historie / Stažené soubory / Rozšíření | الإشارات المرجعية / السجل / التنزيلات / الإضافات | סימניות / היסטוריה / הורדות / תוספים |
| Folder | Mapp | Mappe | Mappe | Kansio | โฟลเดอร์ | Složka | مجلد | תיקייה |
| Approve / Deny | Godkänn / Neka | Godkend / Afvis | Godkjenn / Avslå | Hyväksy / Hylkää | อนุมัติ / ปฏิเสธ | Schválit / Zamítnout | موافقة / رفض | אישור / דחייה |
| Continue / Stop / Archive | Fortsätt / Stoppa / Arkivera | Fortsæt / Stop / Arkivér | Fortsett / Stopp / Arkiver | Jatka / Lopeta / Arkistoi | ดำเนินการต่อ / หยุด / เก็บถาวร | Pokračovat / Zastavit / Archivovat | متابعة / إيقاف / أرشفة | המשך / עצור / העבר לארכיון |

## Regional adaptation notes (Tier 0: `es-419`, `pt-PT`)

- **`es-419`:** Adapt from `es` where Peninsular Spanish differs: `computadora` (not `ordenador`), `archivo` (not `fichero`), `presionar`/`hacer clic` (not `pulsar`/`pinchar`), `ingresa` (not `introduce`), `ustedes` (not `vosotros`), `configuración` (not `ajustes`). Keep `Espacio`/`Espacios`, `Carpetas dinámicas`, `Ghost`, `Peek`, `Biblioteca`, `Ventana rápida`.
- **`pt-PT`:** Authentic European Portuguese matching Chromium `*_pt-PT.xtb` and `aux_library/pt-PT.xtb`: `separador` (not `aba`/`guia`), `ficheiro` (not `arquivo`), `definições` (not `configurações`), `marcador` (not `favorito`), `iniciar sessão`/`terminar sessão`, `transferências`, `ecrã`, `utilizador`, `afixar`/`desafixar` (`Afixados`), `janela de navegação anónima`, `guardar`, `eliminar`, 3rd-person imperative (`Inicie`, `Escolha`, `Tente novamente`).

## Chromium strings reworded from "Chrome"/"Chromium" to "Aux"

Upstream translations already exist for these. Where the rewording only swaps the product name, `scripts/strings/build_checkout_strings.py` derives the translation mechanically with language-aware stem/grammar rules (`fi` `-x` stems, `cs` `Auxu`/`Auxem`, `tr` `Aux'ta`/`Aux'tan`/`Aux'taki`, `ru` `Об Aux`, `uk` `в Aux`, `sv` no-s `Aux`, `da`/`nb` `Aux'`, `fr` elision, `ko` particles) and refuses mechanical swap if any unprotected `Chrome`/`Chromium` stem or broken accelerator survives, or if product-name counts disagree outside ICU plurals.

## Terms decided during translation (strings-a1)

| English | es | fr | de | pt-BR | it | ja | ko | zh-CN | zh-TW |
|---|---|---|---|---|---|---|---|---|---|
| pane (split view) | panel | vue | Ansicht | painel | riquadro | ペイン | 분할 영역 | 窗格 | 窗格 |
| Focus (one split pane) | — | — | — | — | — | — | — | 聚焦 | 聚焦 |
| unload (a tab) | liberar de la memoria | décharger | entladen | liberar da memória | scarica dalla memoria | アンロード | 로드 해제 | 卸载 | 卸載 |
| session ID | ID de sesión | ID de session | Sitzungs-ID | ID da sessão | ID sessione | セッション ID | 세션 ID | 会话 ID | 工作階段 ID |
| workspace (a profile's saved windows) | espacio de trabajo | espace de travail | Arbeitsumgebung | espaço de trabalho | area di lavoro | ワークスペース | 작업 공간 | 工作区 | 工作區 |
| quotation marks | “ ” | « » | „ “ | “ ” | “ ” | 「 」 | ‘ ’ | “ ” | 「 」 |

Cells marked — follow Chromium's existing wording in that locale.
