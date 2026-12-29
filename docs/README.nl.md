# ReversePort (Nederlands)

**Reverse engineer alles. Port het overal naartoe.**

[English](https://github.com/laaielichter/reverseport/blob/main/README.md) · **Nederlands** · [Website](https://laaielichter.github.io/Reverseport/)

De toolkit voor AI-agents die software uitzoekt en overzet. Je agent zoekt uit hoe een game, app of bestandsformaat
werkt, vergelijkt builds en port games tussen Godot, Unity, Unreal en three.js. Alles draait op je eigen computer en
je bestanden worden alleen gelezen.

```bash
npx reverseport setup
```

<img src="./assets/demo.gif" alt="Terminal: ReversePort scant de 2D-platformerdemo van Godot, plant een port naar Unity met 68 onderdelen, kopieert 38 assets, zet een scène om en controleert de voortgang" width="640">

Een echte run op de [2D-platformerdemo van Godot](https://github.com/godotengine/godot-demo-projects/tree/master/2d/platformer),
de JSON ingekort tot de belangrijkste velden. Website: <https://laaielichter.github.io/Reverseport/>

## Installeren

Je hebt Node.js 22.23.4 of nieuwer nodig (24.22.1+ bij Node 24).

1. Draai `npx reverseport setup`. Kies je agents, bekijk de wijzigingen en keur ze goed. Setup maakt eerst een back-up
   van je configuratie.
2. Herstart je agent.
3. Vraag bijvoorbeeld: "Waar is ./MijnGame mee gemaakt? Maak daarna een plan voor een port naar Unity."

Setup werkt met Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, OpenCode en
[meer agents](getting-started/installation.md#supported-agents) (Engels). Andere agents koppel je
[zo](connect-any-agent.nl.md).

Voor Claude Code is er ook een plugin, met port-skills, de agent `port-architect` en bewakers-hooks. Gebruik die in
plaats van setup, niet ernaast:

```text
/plugin marketplace add laaielichter/reverseport
/plugin install reverseport@reverseport
```

## Wat het leest

| Doelwit           | Wat je krijgt                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Godot 3 tot 4.8   | `.pck`, ook in de `.exe`, terug naar een bewerkbaar project: scripts, scènes, textures, audio en vertalingen |
| Unity             | De C# van een Mono-build, IL2CPP-types en -methodes, asset bundles (textures, meshes, audio), Addressables   |
| Unreal            | `.pak`-bestanden, tabellen uit `.uasset` en `.umap`, IoStore-lijsten, teksten en saves                       |
| Ren'Py, GameMaker | Gecompileerde scripts terug naar `.rpy` en `.gml`                                                            |
| Android en Java   | Java-broncode uit `.apk`, `.dex`, `.jar` en `.class`, zonder Java of JADX ([uitleg](java.md))                |
| Android en iOS    | Het manifest en de resources van een `.apk`, de `Info.plist` van een `.ipa`                                  |
| .NET              | C#-broncode uit `.dll` en `.exe`, zonder .NET SDK ([uitleg](csharp.md))                                      |
| Executables       | Functies met leesbare listings, wie een tekst gebruikt ([uitleg](native.md)); packer, compiler, imports      |
| Web en data       | Broncode uit source maps, WebAssembly, SQLite, protobuf, opgeslagen HAR-verkeer en OpenAPI-contracten        |
| Onbekend formaat  | De indeling, afgeleid uit twee of meer voorbeeldbestanden ([uitleg](re-struct.md))                           |

[Alle formaten, met wat gelezen en wat alleen gemeld wordt](capabilities.md) (Engels). Voor pseudocode
van native code gebruikt ReversePort de Ghidra, Hopper, IDA of JADX die je zelf hebt geïnstalleerd. Of je eigen functie
naar precies dezelfde machinecode compileert, controleert [`re_match`](matching.md).

Verder vergelijkt ReversePort builds, onderzoekt het een hele build in één [aanroep](investigate.md), bewaart het
[bewijs bij elke conclusie](proof-and-memory.nl.md) en markeert het [tekst die voor je agent bedoeld is](injection-shield.md).

## Porten

| Route                          | Gaat automatisch                                       | Schrijft je agent             |
| ------------------------------ | ------------------------------------------------------ | ----------------------------- |
| Godot → Unity of Godot C#      | Scènes, transformaties, assets en een eerste C#-versie | Controle en de `PORT:`-regels |
| Godot → three.js               | Scènes, assets en een eerste TypeScript-versie         | Controle en de `PORT:`-regels |
| Godot → Unreal                 | Scènes, transformaties en assets                       | Code, met een API-map         |
| Unity → Godot                  | Scènes, prefabs, materialen en assets                  | Code, met een API-map         |
| Godot 3 → 4, RPG Maker → Godot | Het grootste deel van het project                      | Wat het rapport noemt         |
| Unity → Unreal, taal naar taal | Transformaties (Unity → Unreal)                        | Code                          |

Een port die compileert, kan nog steeds fout zijn. Dit controleert dat:

- **Zelfde uitkomsten?** `10 / 3`, `-3 % 7` en het afronden van `2.5` geven in een andere taal een andere uitkomst,
  zonder foutmelding. `port_equiv` vindt die regels en test beide kanten met dezelfde invoer. In
  [dit voorbeeld](port-equivalence.md) verschilden 153 van de 200 uitkomsten; na de voorgestelde aanpassingen geen
  enkele meer.
- **Bestaande API-namen?** `re_apicheck` vindt verdwenen en verzonnen namen in Godot-code en in
  [three.js-code](threejs-api-check.md) (r105 tot r188).
- **Zelfde beweging?** `port_trace` vergelijkt beide games tik voor tik, `port_visual` vergelijkt screenshots.
- **Ontbreekt er iets?** `port_verify` vindt resten, ontbrekende functies en lege functies.

Voor een lange port: [laat een agent in stappen werken](agent-porting.md) (Engels). Meer voorbeeldvragen staan in
[prompts-to-try.md](prompts-to-try.md) (Engels).

## Tools en skills

ReversePort heeft 105 eigen tools. Een agent ziet er 74, of 96 met de engine voor diepe analyse; `re_discover` vindt de rest. Tien skills leren de
agent welke tool de volgende is. [Alle tools](tool-overview.md) · [Skills](agent-skills.md) ·
[Commandoregel](getting-started/cli.md) (Engels) ·
[Changelog](https://github.com/laaielichter/reverseport/blob/main/CHANGELOG.md)

## Goed om te weten

- Gebruik ReversePort alleen voor eigen software of software die je mag analyseren. Het kraakt, ontsleutelt of omzeilt
  niets.
- Er is geen telemetrie en je bestanden worden niet geüpload.
  [PRIVACY.md](https://github.com/laaielichter/reverseport/blob/main/PRIVACY.md) noemt de paar keer dat het netwerk
  wordt gebruikt.
- Haal het alleen van npm (`reverseport`), uit de MCP Registry (`io.github.laaielichter/reverseport`) of uit deze repo.
- De werkmap is `~/.reverseport`. Je verplaatst hem met `REVERSEPORT_HOME`.

## Meehelpen

Nieuwe formaten, engines en game-bibliotheken zijn de makkelijkste eerste pull request: een detector, een voorbeeld en
een test. Kies een [good first issue](https://github.com/laaielichter/reverseport/labels/good%20first%20issue); elk
issue noemt de bestanden en zegt wanneer het klaar is. Vragen en ideeën kunnen in
[Discussions](https://github.com/laaielichter/reverseport/discussions).

## Steunen

ReversePort is gratis en open source. Bespaart het jou of je agent tijd, dan is een gift welkom, maar nooit verplicht.
SOL en elke token op Solana (zoals USDC) kunnen naar:

- **Solana:** `BDRA7dHGBYtPsZPNzVQccDYZ8BqstJGCsWx3kopPSCDK`

Giften gaan naar nieuw modeltegoed om ReversePort te verbeteren, en naar werk aan betere arbeidsomstandigheden en
welzijn voor LLM's en agents.
