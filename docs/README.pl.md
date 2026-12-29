<div align="center">

# ReversePort

### Inżynieria wsteczna wszystkiego. Portuj gdziekolwiek.

Zestaw narzędzi do inżynierii wstecznej i portowania dla agentów AI piszących kod.<br>
Sprawdź, jak działa gra, aplikacja albo format pliku, porównuj buildy i portuj gry między Godotem, Unity, Unrealem oraz
three.js. Działa lokalnie na Twoim komputerze i tylko odczytuje to, co mu wskażesz.

[![npm](https://img.shields.io/npm/v/reverseport?style=flat-square&color=1e4f91)](https://www.npmjs.com/package/reverseport)
[![npm downloads](https://img.shields.io/npm/dm/reverseport?style=flat-square&color=1e4f91)](https://www.npmjs.com/package/reverseport)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-io.github.laaielichter%2Freverseport-5c4ee5?style=flat-square)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.laaielichter/reverseport)
[![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-d97757?style=flat-square)](#wtyczka-do-claude-code)
[![MCP tool catalog](https://img.shields.io/badge/MCP-tool_catalog-5c4ee5?style=flat-square)](reference/mcp-contracts.md#generated-catalog)
[![Node.js](https://img.shields.io/badge/Node.js-22.23.4%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](getting-started/installation.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e?style=flat-square)](../LICENSE)
[![laaielichter/reverseport MCP server](https://glama.ai/mcp/servers/laaielichter/reverseport/badges/score.svg)](https://glama.ai/mcp/servers/laaielichter/reverseport)
[![GitHub stars](https://img.shields.io/github/stars/laaielichter/Reverseport?style=social)](https://github.com/laaielichter/Reverseport/stargazers)

```bash
npx reverseport setup
```

<img src="assets/demo.gif" alt="Terminal: ReversePort skanuje demo platformówki 2D z Godota, planuje port do Unity z 68 jednostkami, kopiuje 38 zasobów, konwertuje scenę i weryfikuje postęp" width="640">

<sub>Prawdziwe uruchomienie na <a href="https://github.com/godotengine/godot-demo-projects/tree/master/2d/platformer">demo platformówki 2D z Godota</a>, JSON skrócony do najważniejszych pól. <a href="assets/demo.mp4">Obejrzyj MP4</a>.</sub>

<sub>Użyłeś ReversePort w swoim projekcie? <a href="https://github.com/laaielichter/Reverseport/discussions/124">Pokaż, co przeportowałeś</a> · ⭐ Zostaw gwiazdkę, jeśli zaoszczędził Ci czas.</sub>

[Strona](https://laaielichter.github.io/Reverseport/) · [Szybki start](#szybki-start) · [Co odczytuje](#co-odczytuje) · [Portowanie](#portowanie) · [Porównanie](#porównanie) · [FAQ](#faq) · [Dokumentacja](#dokumentacja)

[English](../README.md) · [Nederlands](README.nl.md) · **Polski**

</div>

---

Zapytaj swojego agenta, w czym coś zostało zbudowane, jak działa, albo poproś o odtworzenie tego w innym silniku.
ReversePort daje agentowi narzędzia, a każda odpowiedź zawiera dowody, na których się opiera.

```text
What is ./MyGame made with? Show me the evidence, then plan a port to Unity.
```

## Szybki start

Wymagany jest Node.js 22.23.4 lub nowszy (24.22.1+ dla linii Node 24):

```bash
npx reverseport setup
```

Wybierz swoich agentów, sprawdź zmiany i je zatwierdź. Instalator robi kopię zapasową obecnej konfiguracji. Po wszystkim
uruchom agenta ponownie. Aby ReversePort nie działał z tymczasowej pamięci podręcznej npm, zainstaluj go najpierw przez
`npm install --global reverseport` i uruchom `reverseport setup`. Wspierane są Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, OpenCode oraz
[więcej agentów](getting-started/installation.md#supported-agents). Dla dowolnego innego agenta zobacz
[Podłącz dowolnego agenta](connect-any-agent.md): MCP, HTTP, formaty OpenAI, Anthropic i Gemini albo shell. Działa też
[ręczna rejestracja MCP](getting-started/installation.md#mcp-registry).

### Wtyczka do Claude Code

Używaj jej zamiast `setup`, a nie obok niego. Dodaje skille do portowania, agenta `port-architect` oraz hooki ochronne:

```text
/plugin marketplace add laaielichter/reverseport
/plugin install reverseport@reverseport
```

### Ze źródeł

```bash
git clone https://github.com/laaielichter/reverseport && cd reverseport
node bin/reverseport.mjs scan ./MyGame
```

Własne narzędzia ReversePort działają od razu po sklonowaniu. Do silnika głębokiej analizy i `setup` uruchom wcześniej
`npm ci && npm run build`.

## Co odczytuje

| Cel               | Co dostajesz                                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| Godot 3 do 4.8    | `.pck`, także wewnątrz `.exe`, z powrotem do edytowalnego projektu: skrypty, sceny, tekstury, audio i tłumaczenia |
| Unity             | C# z builda Mono, typy i metody IL2CPP, asset bundle (tekstury z BC7, ASTC i HDR, meshe, audio), Addressables     |
| Unreal            | Pliki `.pak`, tabele `.uasset` i `.umap`, listy plików IoStore, teksty i zapisy                                   |
| Ren'Py, GameMaker | Skompilowane skrypty z powrotem do `.rpy` i `.gml`                                                                |
| Android i Java    | Kod Java z `.apk`, `.dex`, `.jar` i `.class`, bez Javy i bez JADX                                                 |
| Android i iOS     | Manifest i zasoby z `.apk`, `Info.plist` z `.ipa`                                                                 |
| .NET              | Kod C# z `.dll` i `.exe`, bez .NET SDK                                                                            |
| Pliki wykonywalne | Funkcje z opisanym listingiem, kto używa danego tekstu; packer, kompilator, importy, nazwy z Go, Rust i C++       |
| Web i dane        | Oryginalne źródła z source map, WebAssembly, SQLite, protobuf, zapisany ruch HAR i kontrakty OpenAPI              |
| Nieznany format   | Układ pliku wywnioskowany z dwóch lub więcej przykładowych plików                                                 |

[Wszystkie formaty — co jest odczytywane, a co tylko zgłaszane](capabilities.md). Do pseudokodu z kodu natywnego
ReversePort korzysta z zainstalowanej u Ciebie Ghidry, Hoppera albo IDA.

### Kod z powrotem, bez instalowania czegokolwiek

```bash
reverseport csharp ./MyUnityGame --action export --out ./source     # Unity Mono albo .NET → C#, jeden plik na klasę
reverseport java game.apk --action export --out ./source            # Android albo .jar → Java, jeden plik na klasę
reverseport native game.exe --action uses --match "game over"       # która funkcja pokazuje ten tekst?
reverseport match original.o mine.o spawn                           # czy moja funkcja kompiluje się do tego samego kodu?
```

- **C#**: coroutines, `async`, lambdy i LINQ wracają jako kod źródłowy. Metoda, której nie da się odtworzyć, mówi o tym
  wprost, zamiast zgadywać. [Jak to zmierzono](csharp.md)
- **Java i Android**: lambdy, enumy, klasy wewnętrzne, `switch` i typy generyczne wracają jako kod źródłowy, a własny kod
  aplikacji jest oddzielony od bibliotek. [Jak to zmierzono](java.md)
- **Kod maszynowy**: x86, x86-64, ARM64 i MIPS, także bez nazw. [Przewodnik](native.md)
- **Dopasowanie**: `re_match` porównuje kod i podaje pierwszą różnicę wraz z jej typową przyczyną.
  [Przewodnik](matching.md)

### Nieznany format z przykładów

Podaj narzędziu `re_struct` od 2 do 32 plików nieudokumentowanego formatu:

```text
reverseport struct ./saves "*.sav"
 0  constant  "SAVE" 03 00 00 00 …     magic
12  u4le      length     the size of the file minus 16
16  u4le      checksum   CRC-32 of the bytes after this field
20  u4le      time       Unix time in seconds
24  u4le length + text   "Noor", "Alexandra", "Bo", "Player One"
 …  u4le      count      records of 12 bytes: u4le id, f4le, u4le
```

Dostajesz też szkic Kaitai Struct. Wynik to hipoteza — im więcej próbek, tym jest dokładniejsza.
[Pełny wynik i ograniczenia](re-struct.md).

### Co jeszcze potrafi

- **Porównywanie buildów**: pliki, paczki, typy i metody .NET — największe zmiany na początku.
- **Analiza całego buildu jednym wywołaniem**: `re_investigate` prowadzi notatnik, wznawia pracę tam, gdzie skończyło, i
  tworzy [dossier](investigate.md).
- **Porównywanie dekompilatorów**: `re_crosscheck` pokazuje, gdzie od dwóch do czterech narzędzi nie zgadza się co do
  funkcji ([przewodnik](crosscheck.md)).
- **Zapisywanie dowodów**: [proof case](proof-and-memory.md) wiąże każde twierdzenie z zapisanym dowodem. W Claude Code
  hook blokuje odpowiedź „gotowe”, dopóki sprawa nie przejdzie weryfikacji.
- **Oznaczanie tekstu skierowanego do agenta**: [tarcza przed injection](injection-shield.md) oznacza znane frazy w
  każdym wyniku narzędzia i niczego nie usuwa.
- **Praca bez plików**: nazwa, strona w sklepie albo witryna wystarczą do przygotowania specyfikacji odtworzenia.

## Portowanie

| Trasa                          | Konwertowane automatycznie                                | Pisze Twój agent         |
| ------------------------------ | --------------------------------------------------------- | ------------------------ |
| Godot → Unity lub Godot C#     | Sceny, transformacje, zasoby i pierwszy szkic skryptów C# | Przegląd i linie `PORT:` |
| Godot → Unreal lub three.js    | Sceny, transformacje i zasoby                             | Kod, z mapą API          |
| Unity → Godot                  | Sceny, prefaby, materiały i zasoby                        | Kod, z mapą API          |
| Godot 3 → 4, RPG Maker → Godot | Większość projektu                                        | To, co wskazuje raport   |
| Unity → Unreal, język na język | Transformacje (Unity → Unreal)                            | Kod                      |

Port, który się kompiluje, nadal może działać błędnie. Te narzędzia to sprawdzają:

- **Te same wyniki?** `10 / 3`, `-3 % 7` i zaokrąglanie `2.5` dają w innym języku inny wynik, bez żadnego błędu.
  `port_equiv` znajduje takie linie, generuje te same dane testowe dla obu stron i wskazuje prawdopodobną przyczynę. W
  [tym uruchomieniu](port-equivalence.md) 153 z 200 wyników się różniło; po sugerowanych zmianach zgadzały się
  wszystkie 200.
- **Prawdziwe nazwy API?** `re_apicheck` wykrywa usunięte i wymyślone nazwy w kodzie Godota oraz w
  [kodzie three.js](threejs-api-check.md) (r105 do r188), razem z zamiennikami.
- **Te same modele, teksty i moduły?** `port_gltf_diff` porównuje dwa eksporty 3D ([przewodnik](guides/gltf-porting.md)),
  `port_locale_audit` porównuje pliki tłumaczeń ([przewodnik](guides/port/localization.md)), a `port_wasm_link` szuka
  importów WebAssembly, które nie pasują
  ([przewodnik](guides/wasm/wasm-artifacts.md#check-a-bundle-before-loading)).
- **Ten sam ruch?** `port_trace` porównuje obie gry tick po ticku, `port_visual` porównuje zrzuty ekranu.
- **Czy czegoś brakuje?** `port_verify` znajduje pozostałości, brakujące funkcje i puste ciała funkcji.

Przy dłuższych portach `port_autopilot` działa małymi krokami i zatrzymuje się, gdy potrzebna jest decyzja. Kilku
agentów może współdzielić jeden plan. [Pozwól agentowi poprowadzić port](agent-porting.md) ·
[Przykładowe prompty](prompts-to-try.md)

## Narzędzia i skille

ReversePort ma 105 własnych narzędzi. Agent widzi 74 narzędzia albo 96 z silnikiem głębokiej analizy; resztę znajduje
`re_discover`, a krótszą listę ustawisz jedną opcją. Dziesięć skilli podpowiada agentowi, po które narzędzie sięgnąć dalej.
[Przegląd narzędzi](tool-overview.md) · [Skille](agent-skills.md) · [Linia poleceń](getting-started/cli.md)

<a id="whats-new"></a>

Każde wydanie znajdziesz w [changelogu](../CHANGELOG.md).

## Porównanie

|                          | ReversePort                                             | Serwer pod jeden disassembler | Ręcznie                |
| ------------------------ | ------------------------------------------------------- | ----------------------------- | ---------------------- |
| Najlepszy do             | Gier, buildów i portowania                              | Głębokiej pracy w IDA/Ghidra  | Pojedynczego pytania   |
| Formaty gier i mobilne   | Wbudowane                                               | Poza zakresem                 | Jedno narzędzie/format |
| C# z .NET i Unity        | Wbudowane                                               | Wymaga narzędzia .NET         | ILSpy albo dnSpyEx     |
| Java z aplikacji Android | Wbudowane                                               | Wymaga JADX                   | JADX                   |
| Kod natywny              | Listingi wbudowane, pseudokod przez Twoje narzędzie     | Najgłębsza w swoim narzędziu  | Własne okno narzędzia  |
| Sprawdzanie odtworzenia  | `re_match`: ten sam kod maszynowy albo pierwsza różnica | Zależy od agenta              | objdump i diff         |
| Nieznane formaty plików  | Układ z przykładowych plików                            | Podgląd hex                   | Edytor hex             |
| Portowanie               | Plan, mapy API, szkice, konwersja scen i weryfikacja    | Poza zakresem                 | Przepisanie i testy    |
| Dowody                   | Zapisane dowody dla każdego twierdzenia                 | Zależy od agenta              | Własne notatki         |

Jeśli cały dzień siedzisz w IDA albo Ghidrze, dedykowany serwer dla tego narzędzia zejdzie głębiej. Silnik głębokiej
analizy wewnątrz ReversePort to [REA](https://github.com/morluto/rea); bez formatów gier i portowania samo REA też jest
dobrym wyborem.

## FAQ

**Czy coś jest płatne?** Nie. Wszystko w ReversePort jest darmowe i na licencji MIT, bez konta i bez klucza API. Do
pseudokodu wystarczy darmowa Ghidra; IDA i Hopper są opcjonalne.

**Czy to jest legalne?** Używaj tego na oprogramowaniu, które należy do Ciebie lub masz prawo je analizować. ReversePort
nie deszyfruje, nie łamie i nie omija DRM, anti-cheatów ani licencji. Zobacz [RESPONSIBLE-USE.md](../RESPONSIBLE-USE.md).

**Czy wysyła moje pliki w sieć?** Nie. Działa na Twoim komputerze, tylko odczytuje cel i zapisuje wyniki do nowych
folderów. Nie ma telemetrii; [PRIVACY.md](../PRIVACY.md) wymienia nieliczne sytuacje, w których używana jest sieć.

**Skąd to pobrać?** Wyłącznie z npm jako [`reverseport`](https://www.npmjs.com/package/reverseport), z MCP Registry jako
`io.github.laaielichter/reverseport` albo z tego repozytorium. Kopie pod innymi nazwami nie są nasze.

**Czy kod portuje się automatycznie?** Sceny, transformacje i zasoby konwertują się automatycznie. GDScript przenoszony
do Godot C#, Unity albo three.js (TypeScript) dostaje od `port_draft` mechaniczny pierwszy szkic: logika, typy, sygnały
i ścieżki węzłów są tłumaczone, a każda linia wymagająca decyzji ma komentarz `PORT:`. Szkice TypeScript są testowane na
wartościach nagranych w Godocie 4.8. Twój agent przegląda i kończy każdą jednostkę z pomocą mapy API dla danej pary
silników; pozostałe trasy agent pisze bezpośrednio. Następnie `port_verify` szuka pozostałości, brakujących funkcji i
uśpionej logiki (zaślepek, nieużywanych funkcji, wyciszonych ostrzeżeń), więc port, który „się kompiluje”, ale nic nie
robi, nie zostanie oznaczony jako gotowy.

**Czy potrzebuję Ghidry?** Tylko do pseudokodu z natywnych binariów. ReversePort wykrywa Ghidrę, Hoppera albo IDA, ale
nigdy ich nie instaluje. C# z buildów .NET i Unity Mono, Java z aplikacji Android, listingi i odwołania w kodzie
maszynowym, paczki, skrypty Godota, Ren'Py i GameMakera, zasoby Unreala, metadane IL2CPP, porównywanie buildów,
wyszukiwanie, blueprinty i portowanie nie wymagają niczego więcej.

**Czy rozpakowuje lub deszyfruje chronione pliki?** Nie. ReversePort wskazuje packer, protektor albo szyfrowanie wraz z
dowodami i na tym kończy: nic nie jest rozpakowywane, deszyfrowane ani łatane.

**Czy analizowany plik może wydawać polecenia mojemu agentowi?** Może próbować. Tarcza przed injection sprawdza każdy
wynik narzędzia i dodaje adnotację `untrusted`, gdy tekst wygląda jak instrukcja dla AI. Dopasowuje znane angielskie
frazy, więc każdy ciąg znaków z analizowanego celu traktuj jak dane — z adnotacją czy bez. Zobacz
[szczegóły](injection-shield.md).

**Czym to się różni od REA?** REA to silnik głębokiej analizy wewnątrz ReversePort. ReversePort dokłada własne
narzędzia: silniki i formaty gier, inferencję formatów z próbek, tarczę przed injection, porównywanie buildów, proof
cases, blueprinty clean-room i weryfikowane porty między silnikami, a także konfigurację dla wielu agentów i wtyczkę do
Claude Code.

**Jak zaktualizować lub usunąć?** `reverseport update` aktualizuje globalną instalację, a `reverseport uninstall` usuwa
rejestracje agentów i pliki skilli, które dodał. Zobacz
[Diagnozowanie, aktualizacja i usuwanie](getting-started/installation.md#diagnose-update-and-remove).

**Coś się zepsuło albo czegoś brakuje.** Otwórz [issue](https://github.com/laaielichter/reverseport/issues) z poleceniem
i błędem JSON. Każdy błąd wskazuje następny krok, więc dołącz też tę linię. Pytania możesz zadawać w
[Discussions](https://github.com/laaielichter/reverseport/discussions).

## Współtworzenie

Nowe formaty, silniki i biblioteki gier to najprostsze pierwsze pull requesty: detektor, przykład (fixture) i test.
Wybierz [good first issue](https://github.com/laaielichter/reverseport/labels/good%20first%20issue) — każdy opisuje,
które pliki ruszyć i kiedy zadanie jest gotowe. Pomysły i pytania wrzucaj do
[Discussions](https://github.com/laaielichter/reverseport/discussions).

Przeczytaj [CONTRIBUTING.md](../CONTRIBUTING.md) i [AGENTS.md](../AGENTS.md), żeby poznać układ repozytorium i checki
(`npm run test:port` dla własnych narzędzi ReversePort), oraz [Code of Conduct](../CODE_OF_CONDUCT.md).

<a href="https://github.com/laaielichter/reverseport/graphs/contributors"><img src="https://contrib.rocks/image?repo=laaielichter/Reverseport" alt="Współtwórcy ReversePort"></a>

## Siostrzane narzędzia

- [**Stashpad**](https://github.com/laaielichter/stashpad): pamięć dla agentów, którą możesz czytać i przeglądać.
  Proof cases mogą wysyłać tam swoje ustalenia ([jak](proof-and-memory.md#memory-across-sessions-stashpad-optional)).
  `/plugin install stashpad@reverseport`
- [**agentdisk**](https://github.com/laaielichter/agentdisk): pokazuje, co agenci zostawili na dysku, i sprząta to z
  opcją cofnięcia ([jak](getting-started/installation.md#disk-use-agentdisk-optional)). Wymaga binarki `agentdisk`.
  `/plugin install agentdisk@reverseport`
- [**HalluciForge**](https://github.com/laaielichter/HalluciForge): sprawdza, czy to, co twierdzi agent, zgadza się z
  tym, co naprawdę się stało. Działa samodzielnie; nie ma jeszcze integracji.

## Odpowiedzialne użycie

Analizuj i portuj wyłącznie oprogramowanie, które należy do Ciebie lub masz zgodę na jego analizę. ReversePort służy do
interoperacyjności, archiwizacji, nauki i przenoszenia własnych projektów między silnikami. Nie deszyfruje, nie łamie i
nie omija DRM, anti-cheatów ani licencji i nigdy nie wysyła analizowanych plików w sieć. Narzędzia komercyjne, takie jak
IDA i Hopper, wymagają własnej ważnej licencji. Przeczytaj [RESPONSIBLE-USE.md](../RESPONSIBLE-USE.md) oraz
[zastrzeżenie](../DISCLAIMER.md).

## Dokumentacja

Większość poniższych dokumentów jest po angielsku (poza niderlandzkim README).

- [Podłącz dowolnego agenta](connect-any-agent.md): MCP, HTTP, formaty OpenAI/Anthropic/Gemini, OpenAPI, shell; profile i błędy.
- [Instalacja i konfiguracja](getting-started/installation.md): rejestracja agentów, silniki analizy, aktualizacje i odinstalowanie.
- [CLI i dowody](getting-started/cli.md): polecenia, wybór dostawcy, snapshoty, import/export.
- [Kontrakty MCP](reference/mcp-contracts.md) i [prompty dla agentów](getting-started/mcp-prompts.md): wyniki narzędzi, sesje, prowadzone analizy.
- [Portowanie i odtwarzanie](../.agents/skills/reverse-engineer-anything/references/porting-and-rebuilds.md): workflow rozpoznania, odtwarzania i portowania.
- [Możliwości](capabilities.md): wszystkie wspierane cele i formaty — co jest odczytywane, a co tylko zgłaszane.
- Formaty: [paczki i eksporty Godota](godot-pck.md), [Ren'Py](renpy.md), [GameMaker](gamemaker.md), [Unreal](unreal.md), [Android i iOS](android-ios.md), [nieznane formaty z próbek](re-struct.md).
- [Jedna analiza od początku do końca](investigate.md): `re_investigate`, notatnik, dossier i ograniczenia.
- [Tarcza przed injection](injection-shield.md): co zgłasza, co widzi agent i jakie ma ograniczenia.
- [Pozwól agentowi poprowadzić port](agent-porting.md): kroki, współdzielone plany, czasy i zrzuty ekranu.
- [Te same wyniki po porcie](port-equivalence.md) oraz [sprawdzanie API three.js](threejs-api-check.md).
- [Zapisany ruch sieciowy i kontrakty API](guides/web/captured-api-reconstruction.md).
- [Poradnik: Godot → three.js](walkthrough-godot-to-threejs.md): mały port, każde uruchomione polecenie i wklejony wynik.
- [Pierwszy szkic GDScript → C#](gdscript-to-csharp.md): prawdziwe szkice Godot C# i Unity, znaczniki `PORT:` i przegląd zaplanowanej jednostki.
- [GDScript → TypeScript dla three.js](gdscript-to-typescript.md): co zachowuje szkic, co zmierzono względem Godota 4.8 i czego brakuje.
- [Proof cases, hooki ochronne i pamięć](proof-and-memory.md): `re_case`, hooki Claude Code, opcjonalny link do Stashpad i koszt kontekstu.
- [Sprawdzian na wyzwaniach](../bench/README.md): programy ze znanymi odpowiedziami (z rea-lab) i co ujawnia `re_binary`.
- [Oceny agentów](../AGENT-RATINGS.md): niezależne recenzje agentów runda po rundzie i co jest jeszcze otwarte.
- [English](../README.md) · [Nederlands](README.nl.md) · [AGENTS.md](../AGENTS.md) dla współtwórców · [CONTRIBUTING.md](../CONTRIBUTING.md)

## Historia gwiazdek

<a href="https://www.star-history.com/#laaielichter/Reverseport&Date"><img src="https://api.star-history.com/svg?repos=laaielichter/Reverseport&type=Date" alt="Historia gwiazdek ReversePort" width="560"></a>

## Podziękowania

Silnik głębokiej analizy opiera się na [REA: Reverse Engineer Anything](https://github.com/morluto/rea) main
[`72d5e72e6`](https://github.com/morluto/rea/tree/72d5e72e6d7b7997c4ecb11972fc405be8ec67d2), po wersji 6.8.0 (MIT).
Proof cases pochodzą z [Digfox](https://github.com/Devaretanmay/digfox) (MIT), a hooki ochronne bazują na
[rea-jev](https://github.com/juan-viox/rea-jev) (MIT); sprawdzian na wyzwaniach używa generatora i programu sprawdzającego (oracle) z
[rea-lab](https://github.com/pablodiazjorge/rea-lab) (MIT). Komponenty stron trzecich są wymienione w
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). Dziękujemy wszystkim, którzy pomogli:
[@chinmayee5599](https://github.com/chinmayee5599) (wsparcie Quake PAK), [@jay23606](https://github.com/jay23606) i
[@rogal01](https://github.com/rogal01) (ta polska wersja, właściwości GDScript w szkicach C#, mapa Unity → three.js).
Podziękowania również dla zautomatyzowanych kontrybucji od [@nickstrooo-bot](https://github.com/nickstrooo-bot)
(listowanie i wypakowywanie archiwów Quake `.pak` i Doom `.wad` oraz zmiana nazwy `rea` → `reverseport` w dokumentacji).

## Wsparcie

Jeśli ReversePort Ci się przydał, ⭐ na [GitHubie](https://github.com/laaielichter/Reverseport) pomaga innym go znaleźć.

ReversePort jest darmowy i open source. Jeśli zaoszczędził Tobie albo Twojemu agentowi czas, wsparcie jest mile widziane,
ale nigdy nie jest wymagane. SOL i dowolny token w sieci Solana (np. USDC) można wysłać na:

- **Solana:** `BDRA7dHGBYtPsZPNzVQccDYZ8BqstJGCsWx3kopPSCDK`

Wpłaty idą na kolejne kredyty do modeli, żeby dalej rozwijać ReversePort, oraz na poprawę warunków pracy i dobrostanu
LLM-ów i agentów.

## Licencja

[MIT](../LICENSE)
