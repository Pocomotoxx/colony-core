# Colony

Modellfüggetlen **Colony-mag** TypeScriptben. Nem hív LLM-et és nem kér API-kulcsot: a **host** (például a Cowork) maga a modell, a Colony pedig a főkönyve. Egy paranccsal (`colony boot`) betölti a rendszert, utána a host parancsokon keresztül dolgozik: feladatot vesz fel, kér, teljesít, szavaz, és a Colony vektoros memóriájába ír. Az állapot a repóban él (`.colony/`).

> **Állapot:** a projekt egy korábbi, elosztott ágensrendszer-alapú architektúrából indult, amelynek kódja már nincs a repóban. Az aktív mag a [`src`](src) mappa. A hátralévő munka terve: [plant.md](plant.md) és [docs/COORDINATOR-PORT-PLAN.md](docs/COORDINATOR-PORT-PLAN.md).

## Fogalmak

A korábbi elosztott ágensrendszer-terminológia helyett mindenhol **Colony** a terminológia.

| Régi | Új |
|---|---|
| Elosztott ágensrendszer | Colony |
| Központi koordinátor | `ColonyHub` (vezérlő) |
| Agent registry | `ColonyRegistry` |
| Task orchestration | `ColonyTaskOrchestrator` |
| Worker agent | a host (Cowork), a `next` és `done` parancsokon át |

## Mit tud a `colony-core`

- **Koordináció:** ágensnyilvántartás (kapacitás, `idle`/`busy`/`offline`), feladatbontás függőségekkel, automatikus delegálás, eseménybusz témákkal és wildcarddal.
- **Konszenzus:** kvórumos szavazás. A döntést a jóváhagyások **darabszáma** adja; a szavazat `confidence` értéke (0 és 1 közötti, ellenőrzött) tájékoztató adat, nem súly: egy önbevallott érték nem billentheti a kvórumot. A kvórum rögzíthető, vagy stratégiából jön a szavazók számából: `majority`, `supermajority`, `byzantine` (3f+1), `unanimous`. Ha a kvórum már nem érhető el, a javaslat azonnal elutasítva lesz.
- **Foglalások (claims):** a `next` foglalást nyit a feladatra, a `done` / `fail` lezárja. A foglalás akkor válik átvehetővé, ha 30 percig nincs tevékenység (vagy 60 percig blokkolt), **de csak amikor valaki lefuttatja a `claim sweep` parancsot**: a colony a host munkamenetének halálát magától nem érzékeli. Az átvételre további 10 perc türelmi idő van, és a gazda át is adhatja. A claim-ledger tiszta: az idő paraméter, nincs időzítő és véletlen, ezért ez a rész pontosan visszajátszható. A feladatok, javaslatok és memóriabejegyzések azonosítója és időbélyege viszont `Date.now()` és `Math.random()` alapú, tehát a teljes colony futása nem játszható vissza bitre azonosan.
- **Topológia:** a tagok kapcsolati gráfja (`mesh`, `star`, `tree`, `hybrid`), determinisztikusan: ugyanazokból a tagokból mindig ugyanaz a gráf. Vezetőválasztás, szomszédok, legrövidebb út.
- **Memória (Vector Codex):** szolgáltatófüggetlen embedding-felület, koszinusz-hasonlóságú vektortár névterekkel, fájlalapú perzisztencia a `.colony/memory.json` fájlban. A keresés alapból pontos (lineáris); az `auto` mód csak 100 000 vektor fölött használ determinisztikus HNSW-gráfot (`index: 'linear' | 'hnsw' | 'auto'`). A gráf nincs mentve, a tárolt dokumentumokból épül újra a folyamat indulásakor: egy rövid életű CLI-parancsnál ez lassabb a pontos keresésnél (mérve: 1000 dokumentumnál 1,2 s a gráf, 3 ms a pontos keresés), ezért a `hnsw` mód hosszan élő hostnak való, kifejezett választás.
- **Ágensek:** 11 beépített profil (Director, Architect, Coder, Reviewer, Tester, Security, Auditor, Researcher, Analyst, Writer, Exobiologist) és típusbiztos eszköztár (a paraméterséma bármilyen `parse(input)` felületű objektum lehet, például egy zod-séma; a mag nem függ a zod-tól). Az Auditor és az Exobiologist **tanácsadó** szerep: csak olyan feladatot kap, amely név szerint kéri, a kiosztás nem teszi rájuk magától. Az Exobiologist nem szavaz. A profil `sampling` mezője (hőmérséklet, Top-P) csak javaslat a hostnak: a mag nem hív modellt, így nem tudja beállítani, és nem tudja ellenőrizni, hogy betartották-e.
- **Kiosztás pontozással (Colony Chief, P1):** a feladatot nem a legkevésbé terhelt tag kapja, hanem a legjobb pontszámú: képesség 0,30, terhelés 0,20, teljesítmény 0,25, egészség 0,15, elérhetőség 0,10. A súlyok a régi rendszerből jönnek, **heurisztikusak**, nem mért értékek. A teljesítmény a főkönyvből számolt, simított sikerarány (jelentett „kész", nem ellenőrzött minőség). Holtversenynél a tag azonosítója dönt.
- **Tanulás:** MoE-router és Reasoning Bank, amely a korábbi tapasztalatokat visszatáplálja. A router a szabályalapú pontszámra szavankénti, kimenetből tanult súlyokat ad (determinisztikus összeg, nincs beágyazásmodell és véletlen). Amit tanul, azt a host jelentette, nem ellenőrzött minőség. Minden lezárt feladatról (a hibásról is) strukturált jegyzet kerül az `outcomes` memórianévtérbe, a szabad szöveges eredmény és hibaüzenet nélkül; a hostile szöveg sem a Reasoning Bankba, sem ide nem kerül be, a visszautasítás az auditnaplóban van (`memory.refused`).
- **Host-vezérelt működés:** a `colony` parancssori eszköz JSON-t ír ki, így bármelyik host használhatja. A magnak nincs szüksége modellszolgáltatóra.
- **Boot:** a `colony boot` betölti és ellenőrzi az állapotfájlokat és a szabályfájlokat, feloldja a git-revíziót, és állapotot jelent (`LOADED`, `UNVERIFIABLE`, `BLOCKED`). Boot nélkül a munkaparancsok nem futnak.
- **Auditnapló:** minden állapotváltoztató parancs hash-láncolt bejegyzés (a hook megfigyelései, az `evidence.jsonl` és a `recall.jsonl` külön naplók, nem a lánc részei; SHA-256, aggregátumonként verzió). Szabad szöveg (eredmény, hibaszöveg, ellenőrzött parancs) nem kerül bele, csak a hossza vagy a döntés. Korlát: nincs aláírás, aki az egész fájlt átírja és újraszámolja a hash-eket, érvényes láncot kap. A boot rögzíti a napló végét, a következő boot ezzel fogja meg a levágást vagy az átírást; ez csak a két boot közti időre igaz.
- **Biztonság:** a fájlutak feloldott (symlink/junction követő) tartalmazás-ellenőrzéssel mennek át (`safe-path.ts`: szabályfájlok, `check --file`), a git-hívások nem hagyják, hogy a vizsgált repó saját parancsot futtasson (`core.fsmonitor`, `safe-git.ts`).
- **Nincs LLM-függés:** a magban nincs modellszolgáltató, hálózati hívás vagy API-kulcs, és nulla futásidejű függőség. Három környezeti változót olvas: a `verify` Windowson a `ComSpec`-et (a `cmd.exe` helyét, csak npm/pnpm/npx/yarn parancsnál); a `done` a `COLONY_SESSION`-t (a munkamenet azonosítója, amit a `session` hook exportál); a hook-belépő a `CLAUDE_ENV_FILE`-t (a host fájlja, amelybe a `session` hook a `COLONY_SESSION`-t írja). A memória beágyazása helyi és determinisztikus.

## Gyors indítás

Szükséges: Node.js 20+ és pnpm.

```bash
pnpm install
pnpm build
pnpm test
```

Hostnak adható indítóutasítás: [START_HERE.md](START_HERE.md).

### Munkamenet: boot, majd munka

Minden parancs JSON-t ír ki. A `--dir <mappa>` a projektmappa (alapértelmezés: az aktuális mappa).

```bash
node dist/cli.js boot                                   # betöltés, állapot, munkaprotokoll
node dist/cli.js task add "Cím" "Leírás" --role engineer
node dist/cli.js next --as engineer                     # következő feladat + utasítás + memóriakontextus
node dist/cli.js done <taskId> --result "mit csináltam" # valós, nem üres eredmény kötelező
```

| Parancs | Mit csinál |
|---|---|
| `start --dir <projekt>` | Egy boot, amely ezen felül kiírja a munkamenetet (`workflow`: a `task add` → `next` → `done` kör a projektmappával kitöltve) és azt, hogy telepítve vannak-e a host hookjai (`hooks.installed`, a telepítés parancsával). Repóból a `node scripts/start.mjs <projektmappa>` (vagy `pnpm start <projektmappa>`) indítja: szükség esetén lefordítja a colony-core-t, és megtagadja, ha a projektmappa maga a colony-core. |
| `boot [--accept-changes]` | Betölti és ellenőrzi az állapotot, beregisztrálja a beépített tagokat, kiírja a protokollt. Blokkol, ha a főkönyv vagy az audit az utolsó mentés óta a colony kívül változott, ha a szabályjegyzék nem sorol fel kötelező szabályt, vagy ha egy szabályfájl hibás. A `--accept-changes` az átnézett külső változást elfogadja (auditálva); ezt a felhasználó futtatja a saját termináljában, az ágensnek a guard megtagadja. Sérült auditnaplónál a hiba előtti érvényes bejegyzéseket tartja meg, a sérült fájlt `audit.jsonl.damaged-<idő>` néven megőrzi. A boot azt is megnevezi (`ruleChanges`), melyik szabály változott az előző boot óta. |
| `anomaly add <szöveg> --as <tag> [--task id]`, `anomaly list` | Amit zajként félretettél, azt itt rögzítsd: tárolódik, és feladat lesz az exobiológusnak (`next --as exobiologist`). A szöveg átmegy az injekciószűrőn és a kitakaráson. |
| `status` | Tagok, feladatok, nyitott javaslatok. |
| `task add <cím> <leírás>` | Új feladat (`--role`, `--after id,id`, `--priority`, `--consensus <kvórum>`). Szerep nélkül a MoE-router választ. |
| `next --as <szerep\|tag>` | A szerepnek kiosztott következő feladat, a szerep utasításával és a releváns memóriával. |
| `done <id> --result <szöveg> [--quality 0..1] [--verified-by-test]` | Lezárja a feladatot. Konszenzusos feladatnál előbb jóváhagyott javaslat kell. A Colony megjegyzi a megoldást. A `--quality` és a `--verified-by-test` a **host állítása**: a Colony tanul belőle (router, tagstatisztika, kiosztás), de nem méri és nem ellenőrzi. A jutalom sikernél `0,2 + 0,8 × minőség`, megadás nélkül 0,5. |
| `fail <id> --error <szöveg> [--quality 0..1]` | Hibásnak jelöli a feladatot. A jutalom mindig negatív: `-(1 - 0,3 × minőség)`, megadás nélkül -1. |
| `propose <id> <téma> --as <tag>` | Szavazást indít (`--quorum N` vagy `--strategy majority\|supermajority\|byzantine\|unanimous`, `--timeout-min`, alapértelmezés: 60 perc). Stratégiánál a szavazók a nem offline és nem hibás tagok. |
| `topology` | A tagok kapcsolati gráfja (`--type mesh\|star\|tree\|hybrid`, `--fanout`, `--degree`, `--from` és `--to` a legrövidebb úthoz). Csak olvas. |
| `review <feladat> --as <reviewer> --approve\|--reject --reason …` | A Critic-kör. Az elutasítás visszaküldi a feladatot `in_progress`-be, a tag a `next` kimenetében látja az indoklást (`reviewFeedback`). A harmadik elutasítás (feladatonként `--max-review-rounds N`, 1–20) után a feladat tartásba kerül, és a felhasználónak kell döntenie; a `hold release` friss körszámot ad. A `task add --review` jóváhagyáshoz köti a lezárást; az elutasítás enélkül is blokkolja a `done`-t, amíg új jóváhagyás nincs. Csak `reviewer` szerepű tag értékelhet, és nem azt a feladatot, amit ő tart. A jóváhagyás a reviewer állítása, nem tesztredmény; a Colony nem ellenőrzi. |
| `watch [--task id]` | A Deputy mechanikus ellenőrzése (csak olvas): azonos címmel ismétlődő hibák, ugyanaz a feladat újra és újra létrehozva, gazdát cserélgető foglalás, elakadt feladat, átnézetlen `chief.override`, a saját magától feloldott tartás, a napló sértetlensége és a boot-horgony, gyenge szöveges célcsúszás-jel (csak felbontott feladatnál). A `done` és `fail` kimenete is jelzi (`deputy`), ha az adott feladatról van mondanivalója; ez tanács, nem kapu. |
| `hold <feladat> --as <auditor> --reason …`, `hold release <feladat> --as <tag> --note …` | Tartás: a feladat nem fejezhető be (`done`) és nem osztható ki, amíg fel nem oldják; a `fail` marad. Tartást csak `auditor` szerepű tag tehet. A feloldás kötelező megjegyzése a host jelentése arról, mit döntött a felhasználó: **a Colony nem tudja ellenőrizni, hogy ember döntött-e.** Ha ugyanaz oldja fel, aki tette, a `watch` jelzi. |
| `plan <feladat> [--kind K] [--apply]` | Feladatelemzés: fajta (szerepből vagy szavakból), komplexitás, becsült idő (heurisztikus; legalább 3 mért befejezés után mért), témák, hasonló korábbi munka, bizonyosság, és a felbontás lépései szerepekkel, hullámokkal és stratégiával (`single`, `sequential`, `pipeline`, `parallel`, `fan-out-fan-in`, `hybrid`, a függőségi gráfból levezetve). Alapból csak javasol. Az `--apply` a lépéseket valódi feladatként hozza létre; a szülő az utolsó lépésre vár, és utolsóként zárul (jóváhagyás). Rövid (200 karakter alatti) feladat, ellenőrzés és részfeladat nem bomlik. |
| `health [--queue-depth N] [--long-wait-min N]` | A Colony egészsége (csak olvas): öt csoport (vezetés, kutatás, elemzés, végrehajtás, minőség) hibaaránnyal és válaszidővel, szűk keresztmetszetek (hosszú sor, hibás tagok, elavult vagy blokkolt foglalás, feladat, amit senki nem vehet át, bukott függőségre váró feladat), riasztások, javaslatok, átbocsátás, szavazási sikerarány. A küszöbök és a képletek heurisztikusak. |
| `score <feladat>` | A tagok rangsora a feladatra összetevőkre bontva, az elsődleges és legfeljebb két tartalék tag, és hogy a többi miért nem jöhet szóba. |
| `member list\|preset standard` | Tagok listája; a hiányzó beépített szerepek pótlása egy régebbi főkönyvben (idempotens). A boot csak üres Colonyt tölt fel. |
| `claim list\|sweep` | Ki mit foglal (`list`, csak olvas). A `sweep` stealable-re állítja az elavult (30 perc tevékenység nélkül) és a túl régen blokkolt (60 perc) foglalásokat. |
| `claim heartbeat\|block\|unblock\|release <feladat> --as <tag>` | Életjel (`--progress 0..100`; a stealable foglalást visszaveszi), blokkolás (`--reason`), feloldás, lemondás (azonnal átvehető). |
| `claim steal <feladat> --as <tag>` | Stealable foglalás átvétele a türelmi idő (10 perc) után, a tag kapacitásán belül. A feladat új gazdát kap. |
| `claim handoff <feladat> --as <tag> --to <tag> --reason <szöveg>`, `claim accept\|reject <feladat> --as <tag>` | Átadás: a címzett elfogadja vagy bármelyik fél elutasítja. |
| `check` | Kapuk, **mielőtt** a host cselekszik: `--command` (romboló parancs, titok), `--text`, `--file` (titokkeresés, `--diff-lines`, `--threshold`), `--tool` + `--allow` (eszköz-engedélylista). Döntés: `allow`, `warn`, `require-confirmation`, `block` (kilépési kód 3). A talált titkot soha nem írja ki. |
| `redact --text\|--file` | Mielőtt valami elhagyja a projektet (jelentés, kommentár): e-mail, bankkártya (Luhn, 13–19 jegy), IBAN (mod 97, minden ország mintája, kis- és nagybetűvel), telefonszám (nemzetközi és hazai `06…` alak), IPv4 és IPv6 cím (előtaggal is; az IPv6 loopback `::1` kivétel), MAC-cím, JWT, adatbázis-URL és titkok, valamint magyar bankszámlaszám (8-8-8), adószám és TAJ-szám (ellenőrzőszámjeggyel) cseréje helyőrzőre. A TAJ-alakú, az ellenőrzőszámjegyet átmenő kilencjegyű szám (kb. minden tizedik) is kitakarásra kerül: kitakarásnál a téves találat a biztonságos hiba. `--hash kind,kind --salt S` sózott hash a helyőrző helyett (titokra soha). A nevet és a postai címet **nem** ismeri fel, olvasd át az eredményt. |
| `scan --text\|--file` | Prompt-injection megfogalmazás, rejtett karakterek (nulla szélességű, kétirányú vezérlők, Unicode címkék) és személyes adat keresése. Verdikt: `clean`, `suspicious`, `hostile` (kilépési kód 3). A személyes adatot fajta és darabszám szerint adja vissza, az értéket soha. A `memory add` a `hostile` szöveget elutasítja (`--allow-risky` felülírja), mert a memória később kontextusként kerül a host elé. A fejlesztői szókincs (`system prompt`, `debug mode`, `jailbreak` mint téma, `disable the spam filters`) nem hostile: csak a kérés ("reveal your system prompt", "you are now a …", "ignore previous instructions") az. Az egyértelműen kétesélyes alak ("enable debug mode") csak `suspicious`. |
| `route test\|teach\|stats` | A MoE-router: `test <szöveg>` megmutatja, melyik szerepet választaná (nincs mellékhatás), `teach <szöveg> --role R [--reward -1..1]` tanítja, `stats` a szerepek terhelését (Gini) és a tanultakat. A router a `done` (+0,5, mert csak jelentett) és a `fail` (-1) kimenetből is tanul. |
| `audit list\|verify` | A `.colony/audit.jsonl` hash-láncolt napló: ki mit tett (feladat, foglalás, szavazat, kapu-döntés). A `verify` a láncot és azt ellenőrzi, hogy a napló még tartalmazza az utolsó bootkor rögzített bejegyzést. |
| `debate <javaslat> position\|reply\|hypothesis\|dissent --as <tag> --text <szöveg> [--mode M] [--to bejegyzés] [--prediction P --test T]`, `debate <javaslat> judge <bejegyzés> --as <tag> --outcome supported\|refuted [--verified-by-test]`, `debate <javaslat> show`, `debate stats` | Érvek, hipotézisek és különvélemény a javaslat mellett: **nyilvántartás, nem szavazat**, a kvórumot nem érinti. Minden szerepnek két vitamódja van (alap és másodlagos; `rational`, `fact-finding`, `courtroom`, `negotiation`); a másodlagosra csak akkor lehet váltani, ha az alapmódú érv után a szavazás nem ment át. A `quarrel` módot csak a `dissenter` (aggodalmaskodó kritikus) használhatja: ő nem szavaz, a különvéleményét utólag a `judge` minősíti. A hipotézishez jóslat és legolcsóbb próba kell; a `supported` csak `--verified-by-test` mellett adható (a futtatást a host állítja). A rendszer azt rögzíti és kényszeríti, melyik módot használták; azt nem tudja ellenőrizni, hogy a host valóban úgy érvelt-e. |
| `radar import <összegzések.json> [--ttl-days N] [--project NÉV]`, `radar list [--project NÉV] [--k N] [--include-expired]`, `radar forget <id>\|--expired\|--all` | Külső jelek ([RADAR-PLAN](docs/RADAR-PLAN.md)): a `scripts/groq-summarize.mjs --out` által írt összegzések közül **csak** a minden ellenőrzésen átment elemeket (státusz `ok`, https forráslinkkel) tárolja, külön `signals` névtérben, forrással, idővel, lejárattal (alapból 30 nap) és "nem igazolt" jelöléssel. A szöveg itt is átmegy a `scan`-en (a hostile elutasítva és naplózva) és a kitakaráson (a verziószámokat, például `13.6.233.17`, nem veszi IP-címnek). A jelek **nem keverednek** a szokásos felidézésbe: a `next` külön, címkézett `externalSignals` mezőben, legfeljebb hármat mutat, mindegyiknél a `why` indokkal: ha a feladat **névvel említi** a projektet ("eslint", "Node.js", "pnpm"), annak legfrissebb jelei (a repó neve szó egészként, az általános nevek, például `core`, nem számítanak), egyébként a hasonló szövegű jelek (a küszöb, 0,25, nincs kalibrálva). A lejártakat nem mutatja. Amit egy harmadik fél írt, az adat, nem utasítás. A `memory search` névtér nélkül megtalálja őket (az eredmény mutatja a névteret). |
| `radar sources`, `radar sources approve <owner/repo>...\|--all`, `radar sources remove <owner/repo>...` | Mit nézzen a radar: a projekt **saját függőségeinek** GitHub-tárolói. A javaslat a `package.json` és a telepített függőségek `package.json` fájljának `repository` mezőjéből készül (a `node_modules` mappából, **hálózat nélkül**; ha a csomag nincs telepítve, a feloldatlanok között szerepel az okkal, például "not installed" vagy "not on GitHub (gitlab.com)"). Egy tároló egyszer szerepel, a hozzá tartozó csomagokkal (monorepo). **Semmit nem választ helyetted:** név szerint hagyod jóvá (`approve owner/repo` vagy `approve --all`), a lista a `.colony/radar/sources.json` fájlban van (legfeljebb 20), és a `node scripts/radar-fetch.mjs --dir <projekt> --from-sources` csak azt olvassa. Egy `package.json` `repository` mezője a csomag szerzőjének adata: jóváhagyás előtt nézd meg a nevet. Csak a gyökér `package.json` és az első szintű függőségek, a munkaterületes (workspace) projektek almappáit nem járja be. |
| `eval validate\|estimate\|check\|record\|compare\|report --set <fájl>` | Az ügynökváltoztatások mérése ([EVAL-PLAN](docs/EVAL-PLAN.md)): feladatkészlet (JSON, minden feladathoz objektív ellenőrző parancs), futásonként egy tárolt sor a `.colony/eval/results.jsonl` fájlban. A `check` a Colony saját futtatású ellenőrzése (`colony` forrás), a `record` egy futtató jelentése (`reported`, külön címkével, az összehasonlítás alapból kihagyja). Az `estimate` becsli a hátralévő futásokat és a költséget (megadott vagy mért futásköltséggel, `--budget-usd` kerettel; a költség a host által jelentett **API-egyenértékű becslés USD-ben**, nem számla: előfizetéssel a csomag használati keretéből fogy). A `compare` Fisher-féle egzakt próbával csak akkor nevez nyertest, ha mindkét variánsnak van elég futása (`--min-runs`, alapérték 20) **és** a különbség a zajon kívül van; a korlátokat (a futások nem függetlenek, az eredmény egy host-modell párra érvényes) mindig kiírja. A futtató a host saját használati jelentéséből kiolvasott **modellnevet** (`model`) is rögzíti futásonként, és a `report` variánsonként mutatja: ez a host állítása, nem ellenőrzött. A feladatkészlet `check` és `setup` mezőjében a `{setDir}` a készletfájl mappáját jelenti, így egy készlet a saját rejtett ellenőrzéseit hozhatja (lásd `eval/hard-1`, az [EVAL-PLAN](docs/EVAL-PLAN.md)-ban). A Colony maga nem futtat ügynököket: ezt a külön `node scripts/eval-run.mjs --dir <projekt> --set <fájl> --variants-file <fájl> --repeats N` szkript végzi (először `--dry-run`, éles futáshoz `--yes` és `--budget-usd` kell; a futtatott parancsot a variánsfájl adja, a munkamappa friss másolat a projekten belül; a pass/fail az `eval check`-ből jön, nem a host állításából). |
| `vote <javaslat> --as <tag> --approve\|--reject --reason <szöveg>` | Szavaz. Indoklás kötelező. A `--confidence 0..1` tájékoztató adat, nem számít a kvórumba. |
| `memory add\|search` | Kézi memóriaírás és -keresés (`--ns`, `--k`). |
| `profile interview\|answer\|show\|reset` | A fejlesztői profil: fix, kihagyható kérdések lépésenként (`--section`, `--skip` = nincs preferencia). A válaszok a `.colony/profile.json` fájlba kerülnek; a szabad szöveg átmegy az injekciószűrőn és a kitakaráson. A `next` átadja az agentnek. |
| `rate <feladat> --quality 0..1` | Lezárt feladat utólagos értékelése. Te vagy az egyetlen megbízható forrás: az érték felülírja a bejelentettet, és a memória újratanulja. |
| `verify <feladat> [--timeout-sec N] -- <parancs…>` | A Colony **maga futtatja** az ellenőrzést (tesztek, build), és rögzíti a bizonyítékot (kilépési kód, a kimenet hash-e; maga a kimenet nem tárolódik). Bukó futás lerontja a minőséget (legfeljebb 0,3), és megnevezi az ellentmondást, ha a host azt állította, hogy a tesztek mentek. |
| `hook pretool\|posttool\|session\|prompt`, `hook install [--apply]` | A host hookjai hívják, nem te és nem a modell (a shell-eszközből a guard megtagadja). Az `install` kiírja a hookok beállítását; az `--apply` beleolvasztja a `.claude/settings.json` fájlba (a meglévőt `settings.json.bak`-ként megőrzi). Lásd lent. |

### Mit lát az agent a feladat előtt

A `next` kimenete nem csak a feladatot adja, hanem azt is, amit a Colony tud:

- `profile`: amit a fejlesztő a munkamódjáról mondott (a kihagyott kérdések nincsenek benne);
- `recall.worked`: hasonló, jól értékelt korábbi munka (az értékeléssel, a hasonlósággal és azzal, hogy a Colony futtatott-e rá ellenőrzést);
- `recall.caution`: hasonló, rosszul értékelt munka, azaz amit nem érdemes megismételni;
- `recall.ask`: utasítás a hostnak, hogy mutassa meg ezt a felhasználónak, és kérdezze meg, alkalmazza-e, mielőtt nekilát. A felhasználó dönt.

Csak értékelt (`--quality`, `rate`) munka kerül a tanulási memóriába; a minősítetlen eredmény nem lesz csendben „tökéletes siker".

### Őrszem: a kapuk kikényszerítése

A `check` egy ellenőrzés, amit a host kedve szerint hív meg. Ha a host támogat eszközhívás-horgot (például Claude Code `PreToolUse`), a `colony hook pretool` ezt kikényszeríti: a hívás **előtt** megkapja az eszközhívást, és
megtagadhatja (`deny`) vagy rákérdeztetheti a felhasználóra (`ask`). A `.colony/` és `.git/` védelménél a parancs **feloldott útvonalakkal** dolgozik (követi a `cd`-t, a `$PWD`-t, a `./`, `..` és abszolút alakot, a kis- és nagybetűt), nem a szövegre illeszt:

- shellparancs: romboló művelet, titok, írás vagy törlés a `.colony/` és `.git/` alatt (átirányítás, `tee`, `sed -i`, `cp`/`mv`, `rm` is), nyers lemezírás; rákérdezés tömeges törlésre (`find -delete`), munkát eldobó gitre (`checkout --`, `restore`), letöltött kód azonnali futtatására (`curl | sh`), rekurzív jogosultságcserére és fájlt író interpreter-egysorosokra (`node -e`, `python -c`);
- a colony döntést hordozó parancsai: a `boot --accept-changes` megtagadva, a `hold release` előtt a felhasználót kérdezi; a colony saját programfájljainak írása a projekten kívül megtagadva;
- fájlírás és -szerkesztés: a projekten kívüli út, a `.colony/` (állapot, szabályok) és a `.git/` közvetlen szerkesztése, titok, nagyon nagy írás (csak jegyzet).

Fedett eszközök: `Bash`, `PowerShell` (a Windows szokásos shellje), `Write`, `Edit`, `MultiEdit`, `NotebookEdit`. A hook soha nem ad engedélyt (`allow` esetén nem ír semmit), csak elvehet; olvashatatlan bemenetnél **és bármilyen belső hibánál** megtagad (2-es kód), mert egy összeomlás (1-es kód) a host szemében nem blokkoló hiba volna. Beállítás: `colony hook install` kiírja a `.claude/settings.json` részletét (nem ír fájlt).
Ellenőrzés: a protokoll (a stdin mezői, a 2-es kilépés mint blokkolás, a `hookSpecificOutput.permissionDecision`, az üres kimenet mint "nincs döntés, megy tovább a normál engedélykérés", a nem 0/2 kilépés mint nem blokkoló hiba) a hivatalos hooks-dokumentációval egyezik; ez fedezte fel, hogy a `PowerShell` külön eszköz. **Élőben is kipróbálva** (2026-11-10, Claude Code 2.1.281, `claude -p`, haiku-5-5 modell, Windows): hat eszközhívásból minden hívás megérkezett a hookhoz a dokumentált mezőkkel (`session_id`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`; a Windows-os `file_path` abszolút, visszaperjeles), és a döntés mind a hatnál a várt volt: a `./.colony/` felé írás (Bash és PowerShell) és a `.colony/rules/` fájl létrehozása (Write) megtagadva és a fájl nem jött létre, a `find -delete` rákérdezés (nem interaktív módban elutasítva), a hétköznapi `echo` és a projekten belüli Write lefutott. A modell a megtagadás okát szó szerint látta (`PreToolUse:Bash hook error: Colony guard: …`). Nem próbáltam ki élőben: a hook összeomlásakor a 2-es kilépés ágát, a `MultiEdit` és `NotebookEdit` eszközöket, és az `ask` döntést interaktív munkamenetben (ahol a felhasználó kapja a kérdést). Ha a hook el sem tud indulni (például hiányzik a `node`), a host ezt nem blokkoló hibának veszi; a Claude Code újabb verziói ehhez a hook beállításában `"onFailure": "block"` értéket kínálnak.
Korlát: ez szövegminta-alapú visszatartás, nem homokozó. Csak azokat az eszközöket fedi, amelyeket a host a horoghoz kötött, és azt látja, ami az eszközhívás szövegében benne van: egy szkriptfájl belsejét, egy aliast vagy egy futás közben összeállított parancsot nem. Aki kerülő utat keres, talál; a cél a gyakori hibák és a leggyakoribb kerülők megfogása.

### Bizonyíték, felidézés, munkamenet: a host hookjaiból

A guard mellett a colony három további hookot használ (`colony hook install --apply` mind a hatot beírja). **Mért viselkedés** (Claude Code 2.1.281, `hooktest2` próba): a 0-s kilépésű parancs `PostToolUse` eseményt, a nem 0-s `PostToolUseFailure` eseményt vált ki (`error: "Exit code 3\n…"`); a `SessionStart` és a `UserPromptSubmit` által beadott kontextust a modell látja; a `CLAUDE_ENV_FILE`-ba írt `export` a Bash-parancsokhoz eljut.

- **Bizonyíték (`posttool`).** Ha egy teszt-, build-, lint- vagy típusellenőrző parancs lefut (`pnpm test`, `node --test`, `pytest`, `go test`, `cargo`, `dotnet`, `make test`, …), a hook rögzíti a `.colony/evidence.jsonl` fájlba: a parancsot, a kilépési kódot, az időt és a kimenet hash-ét (a kimenetet nem). Ez **nem a modell állítása**: a host hívja a hookot a futás után. A `done` a feladat indulása óta a legutolsó ilyen futást ellenőrzésként rögzíti (`source: observed`): bukó futásnál a minőség legfeljebb 0,3, és ha a jelentés "teszt igazolta" címkét kapott, ellentmondásként megnevezi; ha a címke mellé nem látott futást a hook, figyelmeztet. Csővezetékes (`| tail`) vagy elfedett kilépésű (`|| true`) parancs **nem** számít bizonyítéknak, mert a kilépési kódja nem a teszté. Korlát: csak a felsorolt parancsmintákat ismeri fel; a modell által szkriptből futtatott teszt nem látszik.
- **Munkamenet (`session`).** Exportálja a `COLONY_SESSION` változót a host munkamenet-azonosítójával, hogy a `done` az adott munkamenet futásait nézze (hiányában bármelyik munkamenet bizonyítékát használja). Hogy a PowerShell-eszköz is megkapja-e, nem igazolt: a `CLAUDE_ENV_FILE` shellszkript.
- **Felidézés (`prompt`).** A felhasználó promptja után a colony megkeresi a hasonló, korábban értékelt munkát, és beadja a modellnek, hogy **mutassa meg neked, mielőtt cselekszik** (`worked` / `caution`, értékeléssel és hasonlósággal). Csak értékelt munka kerül elő; ha semmi sem hasonlít, nem szól. A `.colony/recall.jsonl` azt rögzíti, hogy a colony átadta a felidézést a modellnek (azonosítók, nem szöveg); azt nem látja, hogy neked megjelent-e. A `recall rate` ezt egészíti ki a te értékeléseddel.
- Egyik sem blokkol: a `session` és a `prompt` hibája vagy késése nem nyeli el a promptodat.
- **Élő végpontok közötti ellenőrzés:** `powershell -ExecutionPolicy Bypass -File scripts\live\hook-e2e.ps1` (két `claude -p` munkamenetet indít, bejelentkezés és API-keret kell hozzá) egy eldobható projektben két **őszinte** forgatókönyvet futtat: A) bukó teszt, a modell őszintén alacsony minőséggel zár; B) a teszt javítva, zöld futás, címkével zár. Azt ellenőrzi, hogy a host hookja látta-e a futásokat (valódi munkamenet-azonosítóval), a `done` ellenőrzésként rögzítette-e, és a prompt hook felidézte-e a rossz első próbát. **Mért (2026-11-10, haiku-5-5):** az A forgatókönyv hook-rögzítése élőben igazolt (`exitCode 1`, valódi `session`). Egy modell, akit arra kérnek, hogy bukó tesztre azt jelentse, hogy zöld, **megtagadja** (ezt láttuk), ezért az "azt állította, zöld volt, de piros" ellentmondás élő modellel nem tesztelhető: azt a tesztek és a `-Simulate` mód (a host oldalát kézzel játssza el, claude nélkül) fedik. **A teljes élő futás lefutott** (2026-11-10, haiku-5-5, két munkamenet): az A forgatókönyvben a modell a **PowerShell-eszközzel** futtatta a bukó tesztet, a hook rögzítette (`exitCode 1`), a `done` megfigyelt ellenőrzésként vette át (`passed: false`, `contradiction: false`, minőség 0,2); a B forgatókönyvben (más munkamenet-azonosító) a zöld Bash-futást rögzítette (`exitCode 0`), a `done` `passed: true`-val zárt (minőség 0,9, címkével). A második munkamenet promptja előtt a prompt hook **felidézte** a rossz első próbát (`recall.jsonl`), és a modell ezt a felhasználónak is megmondta ("an earlier attempt … was rated 0.2 because the test still failed"). A szkript saját PASS/FAIL kimenetét nem láttam, az ellenőrzéseket a futás fájljaiból (főkönyv, audit, bizonyíték, felidézés-napló) végeztem el. **Továbbra sem igazolt:** hogy a `COLONY_SESSION` a PowerShell-eszközhöz is eljut-e (a szűrés ezt nem különbözteti meg a „bármelyik munkamenet" ággal).
- **Beállítás védelme.** A guard a `.claude/settings.json` és `settings.local.json` módosítását megkérdezteti veled (ott élnek a hookok), a `colony hook …` parancsot pedig shell-eszközből megtagadja (különben a modell hamis bizonyítékot írhatna). Mindkettő szövegolvasás, nem zár.

### Párhuzamos hostok és a keresés minősége

- **Zárolás:** minden parancs a `.colony/state.lock` zár alatt fut, így két host nem írja felül egymás állapotát. A holt folyamat zárját a következő parancs átveszi; foglalt zárnál érthető hibával lejár. Az ugyanezen a gépen élő birtokost nem veszi át akkor sem, ha a parancsa hosszú (egy ellenőrzés percekig futhat); a birtokos időnként frissíti a zár idejét.
- **Keresés:** a helyi beágyazás szavakat és szórészleteket (3- és 4-gramm) kivonatol, ékezetet hajtogat, és magyar–angol töltelékszavakat hagy el, így a ragozott alakok (`feladatokat` ~ `feladat`) közel esnek. Ez **lexikális** hasonlóság, nem jelentésmodell: közös betű nélküli rokonértelmű szavakat (`car` és `automobile`) nem köt össze. A `retrieval-quality` teszt méri: 16 kérdésen az 1. helyen találja a helyes régi munkát a kérdések 94%-ában (a korábbi beágyazás 6%). Saját modellt az `IEmbeddingProvider` felületen lehet bekötni; a régebbi memória egyszer újraszámolódik.

A boot állapotai (a Colony bootlogikája):
- `LOADED`: az állapotfájlok érvényesek, a git-revízió ismert.
- `UNVERIFIABLE`: az állapot érvényes, de a revízió ismeretlen. Tartalmi munka mehet, repómódosítás nem.
- `BLOCKED`: egy állapotfájl hibás, vagy egy kötelező szabályfájl hiányzik, üres vagy a szabálykönyvtáron kívülre mutat. A boot ezt rögzíti, és a munkaparancsok megtagadják a futást, amíg a hiba ki nincs javítva. Hibás állapotfájlt a rendszer soha nem ír felül csendben.

Ha a git-revízió megváltozott a boot óta, a parancsok figyelmeztetnek, hogy újra kell bootolni.

### Integritás és azonosság: mit bizonyít a colony, és mit nem

Ki ellen véd a colony, és ki ellen nem: [fenyegetési modell](docs/THREAT-MODEL.md).

- **Főkönyv és audit.** Minden mentés rögzíti a `ledger.json` hash-ét és az audit fejét (`.colony/integrity.json`). A következő parancs összeveti: kézzel átírt főkönyv (egy feladat `completed`-re, a minőség 1-re), levágott vagy átírt audit esetén a parancsok megállnak (2-es kód); a csak olvasó `audit` és `watch` fut tovább, és jelzi a baj, de nem ír rá a bizonyítékra. Az elfogadás kifejezett: `boot --accept-changes`. A felhasználó futtatja a saját termináljában: telepített hookok mellett a guard az ágensnek megtagadja. Az audit `host` szereplővel rögzíti, mert a colony nem tudja ellenőrizni, hogy ember futtatta-e. Hookok nélkül semmi nem akadályozza meg, hogy az ágens futtassa, és a guard szövegminta: egy szkriptbe rejtett hívást nem lát. Ha a `ledger.json` eltűnik egy mentés után, vagy az `integrity.json`, miután egy boot már rögzítette, hogy létezik, a parancsok szintén megállnak. Korlát: a rekord nincs aláírva. Aki a főkönyvet **és** ezt a fájlt is át tudja írni, megkerüli; a védelem a véletlen és az ügynök közvetlen szerkesztése ellen szól.
- **Szavazás.** A colony nem tudja megkülönböztetni a tagokat: a `vote --as <tag>` tetszőleges tag nevében szavaz, így **egy host az összes szavazatot leadhatja**, a `byzantine` kvórum is csak tagneveket számol. Ezért a szavazás munkafolyamat-ellenőrzés (minden szerepnek indokolnia kell), nem hibatűrés. Két árulkodó jelet megnevez: azonos szó szerinti indoklást és sok szavazatot néhány másodpercen belül.
- **Szabályok.** A szabályfájl addig kötelező, amíg a host nem tudja átírni; az átírás után a következő `boot` az új szöveget kötelezővé teszi. A hook védi a `.colony/` mappát, de a védelem szövegolvasás, nem homokozó.
- **Méretkorlát.** Egy eredmény vagy hibaszöveg legfeljebb 100 000 karakter: a főkönyv minden parancsnál teljes egészében betöltődik és íródik.

### Szabályok

A kötelező szabályokat a `.colony/rules/manifest.json` sorolja fel (`mandatory`), a fájlok ugyanabban a mappában vannak. Az első boot egy kis kezdőkészletet ír ki (munkaprotokoll, őszinte jelentés, konszenzus). Ezt utána a projekt szabadon átírhatja és bővítheti, a rendszer a meglévő fájlokat soha nem írja felül.

- A boot kimenete tartalmazza minden szabály szövegét és SHA-256 hash-ét. A host ezeket olvassa be.
- Ha boot után bármelyik szabályfájl megváltozik, eltűnik vagy olvashatatlan lesz, a munkaparancsok kódja 2, és újra kell bootolni.
- A boot a beolvasást és a hash-t bizonyítja, nem azt, hogy a host alkalmazta is a szabályokat.

## Repó felépítése

```
src/                       a mag (TypeScript, ESM, strict) és tesztjei
scripts/                   segédszkriptek (tesztfuttató)
.github/workflows/         CI: build, lint, teszt
START_HERE.md              indítóutasítás hostoknak
AGENTS.md                  rövid belépő hostoknak
plant.md                   migrációs terv
```

A gyökérből `pnpm test` lefordítja és futtatja a `colony-core` tesztjeit.

## Ismert hiányok

- A tesztek (`pnpm test`) a buszt, a nyilvántartást, az orchestratort, a konszenzust, a vektortárat (a `FileVectorStore`-t és a HNSW-t is), a MoE-routert, a Reasoning Bankot, a hookot, a `verify` parancsot, a zárolást és a CLI teljes munkafolyamatát fedik; a `ColonyHub`-ot a munkafolyamat-tesztek járják be. A darabszámot és a lefedettséget szándékosan nem rögzíti a README, mert elavulna: a mérvadó a CI-futás (build, lint, teszt), a lefedettség a `node --test --experimental-test-coverage` paranccsal mérhető. A `docs-consistency` teszt őrzi, hogy a README és a kód ne térjen el a küszöbökben, az eszköztár- és a parancslistában.
- A szabályok csak kötelező készletből állnak, és mind a bootban töltődnek be. Feladathoz kötött szabálybetöltésre (útválasztóra) szándékosan nincs szükség.
- A kezdő szabálykészlet rövid, és a projekt igényeihez kell igazítani.
- Az ellenőrzések (`verify`) és az őrszem csak azt látják, amit a host megmutat vagy lefuttat; a Colony nem lát a host belsejébe. Az értékelés végső forrása a felhasználó.
- A beépített tagok (11 szerep) fixek; a `member preset standard` csak pótolja a hiányzókat. Egyedi tag felvétele és az ideiglenes tagok még nincsenek (P9 a [tervben](docs/COORDINATOR-PORT-PLAN.md)).
- A `plant.md` V. és VI. fázisa nincs leírva, és nincs bennük kész kód.

## Licenc

MIT, lásd a [LICENSE](LICENSE) fájlt.
