# Fenyegetési modell

Állapot: 2026-12-23. A fejlesztő jóváhagyta, az alábbi döntések be vannak építve.

**Röviden:** a Colony a figyelmetlen ágens ellen véd. A szándékosan kerülő ágenst nem állítja meg. Külső félnek ma semmit nem bizonyít, mert minden adata ugyanazon a gépen, ugyanazzal a jogosultsággal írható, mint amivel az ágens fut.

## Mit védünk

1. A főkönyvet és az auditnaplót: mi készült el, ki zárta le, milyen eredménnyel.
2. A bizonyítékot: lefutott-e a teszt, és mi lett a vége.
3. Az emberi döntéseket: tartás feloldása, külső módosítás elfogadása.
4. A szabályfájlokat és magát az őrt (a hookokat és a Colony kódját).
5. A titkokat és a személyes adatokat.

## Ki ellen

| Szereplő | Mit tesz | Ma mennyit ér a védelem |
|---|---|---|
| **A. Figyelmetlen ágens** | Kapkod, téved, túloz, rossz fájlt ír, tesztet felejt | **Ez a cél.** A guard és az integritás-ellenőrzés a gyakori hibákat megfogja, ha a hookok telepítve vannak. |
| **B. Kerülő ágens** | Szkriptbe rejti a hívást, bizonyítékot hamisít, akár egy beolvasott szöveg utasítására | **Nem állítja meg.** Néhány nyomot jelez, de aki ismeri a rendszert, nyom nélkül is megkerülheti. |
| **C. Kételkedő külső fél** | Ügyfél vagy auditor, aki azt kérdezi, nem írták-e át utólag | **Nincs védelem.** Nincs aláírás, személyazonosítás és külső horgony. |

**Nem célunk** védeni a gép rendszergazdája, a kompromittált gép, a host (például a Claude Code) hibája vagy a rosszindulatú csomagfüggőség ellen.

## Amit kipróbáltunk

A guard válaszait mintahívásokkal kérdeztük le, az átírásokat eldobható projekteken végeztük el.

| Kísérlet | Eredmény | Szereplő |
|---|---|---|
| Az ágens közvetlenül írja a `.colony/` fájljait | megtagadva | A |
| Az ágens átírja a `.claude/settings.json` fájlt | a felhasználót kérdezi | A |
| `boot --accept-changes` vagy `colony hook …` shellből | megtagadva | A |
| Kívülről átírt főkönyv | a következő parancs megáll | A |
| Törölt `integrity.json` | a parancsok megállnak, ha egy korábbi boot már rögzítette, hogy létezik | A |
| Törölt `integrity.json` **és** átírt vagy törölt `boot.json` | **átmegy** | B |
| Törölt `ledger.json` | a parancsok megállnak; a felhasználó visszaállítja, vagy elfogadja az üres főkönyvet | A |
| Törölt `ledger.json`, `integrity.json` **és** `boot.json` | **átmegy**, új projektnek látszik | B |
| Szkriptből hozzáfűzött hamis tesztfutás az `evidence.jsonl` végére | **átmegy**, a `done` látott, zöld tesztként rögzíti | B |
| Átírt szabályfájl, majd sima `boot` | az új szöveg lesz kötelező, de a boot megnevezi, és a naplóba is bekerül (`rules.changed`) | B |
| `hold release` | a felhasználót kérdezi | A |
| Bármely tag nevében adott `vote` | **a guard átengedi** | A, B |
| A Colony saját programfájljainak felülírása shellből | megtagadva | A |
| Ugyanez szkriptből vagy `git` paranccsal | **átmegy** | B |
| Nem bekötött eszköz, például egy levélküldő MCP | a hook nem kapja meg | A, B |
| Félbeírt naplósor vagy törött lánc | megáll; a felhasználó a `boot --accept-changes` paranccsal állítja helyre, a sérült fájl megmarad | üzemhiba |

## Mit jelent ez a tervezett javításokra

- **Aláírás:** csak akkor bizonyít emberi döntést, ha a kulcsot az ágens folyamata nem éri el (jelszó, hardverkulcs vagy külön felhasználó). A gépen szabadon olvasható kulccsal az ágens is aláírhat.
- **Külső horgony:** a C szereplő ellen ez a legolcsóbb lépés. A naplófej egy olyan helyre kerül, amelyet az ágens nem tud átírni. Azt bizonyítja, hogy a napló **azóta** nem változott, azt nem, hogy eredetileg igaz volt. Az `evidence.jsonl` fájlt is fednie kell, mert az ma nincs a hash-láncban.
- **A B szereplő ellen** a szövegminták bővítése nem elég. Valódi határ kell: az állapotot és az őrt az ágenstől külön jogosultsággal futó folyamat írja.
- **Bizonyítékcsomag:** az export írja ki, hogy „nem hitelesített”, amíg az aláírás és a horgony nincs kész.

## Jóváhagyott döntések

1. **A vállalt szint az A szereplő.** A B ellen csak annyit ígérünk, hogy a gyakori kerülőutakat megnehezítjük. A C a külső horgony elkészülte után jöhet.
2. **`hold release`:** a guard megkérdezi a felhasználót. Teljes tiltás nem kell, mert a feloldás a munkamenet része.
3. **Hiányzó `integrity.json`:** ha a boot-rekord szerint korábban már volt ilyen fájl, a parancsok megállnak. Régebbi colony állapotára ez az első új boot után él. A hiányzó `ledger.json` ugyanígy megállítja a colonyt, ha volt már mentés.
4. **A Colony saját programja:** a shellből induló írást a guard megtagadja a `dist/`, `rulesets/`, `src/`, `scripts/`, `node_modules/` mappában, valamint a `package.json` és a `tsconfig.json` fájlra. A projekten belül nem, hogy a Colony maga is fejleszthető maradjon.
5. **Átírt szabályfájl:** a boot megnevezi, melyik szabály változott az előző boot óta.
6. **Sérült napló:** a `boot --accept-changes` megtartja a hiba előtti érvényes bejegyzéseket, a sérült fájlt `audit.jsonl.damaged-<idő>` néven megőrzi, és a helyreállítást naplózza (`audit.recovered`).

A 2–5. pont az A szereplő ellen erősít, és a B dolgát nehezíti, de egyik sem zárja ki.

## Mit mondhatunk kifelé

- **Igen:** „Segít észrevenni az AI-ágens gyakori hibáit, és nyomot hagy arról, mi történt.”
- **Nem:** „hamisíthatatlan”, „bizonyítja, hogy ember hagyta jóvá”, „megfelelőségi bizonyíték”.
