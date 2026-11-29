# Translate a small Godot game

Use `reverseport strings` to extract two player-facing strings from a Godot 4
project, fill in a Dutch translation, and write a translated copy. Start with
[ReversePort installed](../../getting-started/installation.md) and run the
commands from the directory that contains `game/`.

## Create the example project

Create an empty `game/` directory with the following three files. The scene
contains one label. Its attached script formats a coin count into
`tooltip_text` using the `%d` integer placeholder.

`game/project.godot`

```ini
config_version=5

[application]

config/name="Coin HUD"
run/main_scene="res://hud.tscn"

[rendering]

renderer/rendering_method="gl_compatibility"
```

`game/hud.tscn`

```text
[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://hud.gd" id="1"]

[node name="HUD" type="Label"]
offset_left = 16.0
offset_top = 16.0
offset_right = 216.0
offset_bottom = 56.0
mouse_filter = 0
text = "Collect coins"
script = ExtResource("1")
```

`game/hud.gd`

```gdscript
extends Label

func _ready() -> void:
	tooltip_text = tr("Coins collected: %d") % 0
```

## Extract the strings

```sh
reverseport strings ./game --format all --out ./l10n
```

The report from this run counted one script string and one scene label.
The `…` lines in the report excerpts mark omitted fields.

```text
…
  "strings": 2,
  "words": 5,
  "perKind": {
    "code": 1,
    "Label": 1
  },
…
```

The command writes three files to `l10n/`.

| File                | Contents                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `game.pot`          | A gettext template with source text in `msgid`, empty `msgstr` fields, and source references.         |
| `game.csv`          | One row per occurrence, with its ID, source location, source text, and a blank `translation` column.  |
| `game.strings.json` | A machine-readable catalog with entry IDs, file and location, source text, and detected placeholders. |

## Fill in the Dutch translation

```sh
cp ./l10n/game.pot ./l10n/nl.po
```

Edit `l10n/nl.po` and fill in the two `msgstr` values as shown below. Keep
both `msgid` values as generated and carry `%d` into the Dutch tooltip so the
script can still insert the count. The excerpt omits the catalog header.

```po
#: hud.gd:4
#. L4 tr
#, c-format
msgid "Coins collected: %d"
msgstr "Verzamelde munten: %d"

#: hud.tscn:11
#. HUD text
msgid "Collect coins"
msgstr "Verzamel munten"
```

## Apply the translation to a copy

Use a new or empty output directory. The `--lang nl` option labels the
language in the apply report.

```sh
reverseport strings ./game --action apply --translations ./l10n/nl.po --out ./game-nl --lang nl
```

The command exited with status `0` and applied both translations.

```text
…
  "filesChanged": 2,
  "filesCopied": 1,
  "applied": 2,
  "problems": [],
  "lang": "nl",
  "strings": 2,
  "translated": 2,
  "untranslated": 0,
…
```

The label text changed in `game-nl/hud.tscn`.

```text
text = "Verzamel munten"
```

The tooltip expression changed in `game-nl/hud.gd`.

```gdscript
	tooltip_text = tr("Verzamelde munten: %d") % 0
```

## See what happens when a placeholder is missing

```sh
cp ./l10n/nl.po ./l10n/nl-bad.po
```

Edit `l10n/nl-bad.po` and delete just the two characters `%d` from
`msgstr "Verzamelde munten: %d"`. Leave the space before the closing
quote, the original `msgid`, and the label entry as they are.

```sh
reverseport strings ./game --action apply --translations ./l10n/nl-bad.po --out ./game-nl-bad --lang nl
```

The command still exited with status `0`. Check `problems` in the report
to catch skipped translations.

```text
…
  "filesChanged": 1,
  "filesCopied": 2,
  "applied": 1,
  "problems": [
    {
      "id": "hud.gd#L4#tr",
      "problem": "placeholders differ: \"%d\" vs \"\""
    }
  ],
  "lang": "nl",
  "strings": 2,
  "translated": 1,
  "untranslated": 1,
…
```

In `game-nl-bad/hud.tscn`, the label was still `text = "Verzamel munten"`.
The copy kept the original tooltip expression in `game-nl-bad/hud.gd`.

```gdscript
	tooltip_text = tr("Coins collected: %d") % 0
```

All three files in `game/` were byte-for-byte identical to their originals
after both runs. To fix the catalog, restore `%d` in the Dutch `msgstr` and
apply it to a new or empty output directory.
