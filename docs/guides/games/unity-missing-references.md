# Find missing Unity references

When Unity shows **Missing (Mono Script)** after assets were moved or copied,
check the asset GUIDs. Unity stores each asset's GUID in its `.meta` file.
`reverseport refs` compares those GUIDs with references in text-serialized Unity
assets and reports missing or duplicated metadata without modifying the project.

## Create a small project

Use a POSIX shell with ReversePort on your `PATH`. Run this block in an empty
scratch directory. Keep Unity closed while creating and auditing the broken
copy, since importing it can change the `.meta` files.

```sh
mkdir -p MyProject/Assets MyProject/ProjectSettings
cat > MyProject/ProjectSettings/ProjectVersion.txt <<'EOF'
m_EditorVersion: 2022.3.1f1
EOF

cat > MyProject/Assets/Player.cs <<'EOF'
using UnityEngine;

public sealed class Player : MonoBehaviour
{
}
EOF
cat > MyProject/Assets/Player.cs.meta <<'EOF'
fileFormatVersion: 2
guid: 11111111111111111111111111111111
MonoImporter:
  externalObjects: {}
  serializedVersion: 2
  defaultReferences: []
  executionOrder: 0
  icon: {instanceID: 0}
  userData:
  assetBundleName:
  assetBundleVariant:
EOF

cat > MyProject/Assets/Demo.prefab <<'EOF'
%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &1000
GameObject:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  serializedVersion: 6
  m_Component:
  - component: {fileID: 4000}
  - component: {fileID: 1140}
  m_Layer: 0
  m_Name: Demo
  m_TagString: Untagged
  m_Icon: {fileID: 0}
  m_NavMeshLayer: 0
  m_StaticEditorFlags: 0
  m_IsActive: 1
--- !u!4 &4000
Transform:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 1000}
  serializedVersion: 2
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalPosition: {x: 0, y: 0, z: 0}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_ConstrainProportionsScale: 0
  m_Children: []
  m_Father: {fileID: 0}
  m_LocalEulerAnglesHint: {x: 0, y: 0, z: 0}
--- !u!114 &1140
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 1000}
  m_Enabled: 1
  m_EditorHideFlags: 0
  m_Script: {fileID: 11500000, guid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, type: 3}
  m_Name:
  m_EditorClassIdentifier:
EOF
cat > MyProject/Assets/Demo.prefab.meta <<'EOF'
fileFormatVersion: 2
guid: 22222222222222222222222222222222
PrefabImporter:
  externalObjects: {}
  userData:
  assetBundleName:
  assetBundleVariant:
EOF

printf '%s\n' 'Original note' > MyProject/Assets/Note.txt
printf '%s\n' 'Independent copy' > MyProject/Assets/NoteCopy.txt
cat > MyProject/Assets/Note.txt.meta <<'EOF'
fileFormatVersion: 2
guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
TextScriptImporter:
  externalObjects: {}
  userData:
  assetBundleName:
  assetBundleVariant:
EOF
cp MyProject/Assets/Note.txt.meta MyProject/Assets/NoteCopy.txt.meta
printf '%s\n' 'New asset without metadata' > MyProject/Assets/Loose.txt
```

## Audit the broken copy

```sh
reverseport refs ./MyProject
printf 'exit=%s\n' "$?"
```

`unityProject` is the absolute path to the project. It will vary with your
scratch directory.

```text
{
  "unityProject": "/tmp/reverseport-refs-81/MyProject",
  "summary": {
    "metaFiles": 4,
    "guidsDeclared": 3,
    "references": 1,
    "dangling": 1,
    "duplicateGuids": 1,
    "assetsWithoutMeta": 1,
    "metaWithoutAsset": 0,
    "unreferencedAssets": 2
  },
  "dangling": {
    "items": [
      {
        "guid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "kinds": [
          "script"
        ],
        "files": [
          "Assets/Demo.prefab"
        ],
        "fileIDs": [
          "11500000"
        ],
        "suggestions": [
          {
            "asset": "Assets/Player.cs",
            "guid": "11111111111111111111111111111111",
            "why": "script never referenced by any other asset"
          }
        ]
      }
    ],
    "truncated": false,
    "total": 1
  },
  "duplicateGuids": {
    "items": [
      {
        "guid": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "assets": [
          "Assets/Note.txt",
          "Assets/NoteCopy.txt"
        ],
        "referenced": false,
        "note": "Two .meta files declare the same guid (copied outside Unity); references resolve to whichever Unity imports first."
      }
    ],
    "truncated": false,
    "total": 1
  },
  "assetsWithoutMeta": {
    "items": [
      "Assets/Loose.txt"
    ],
    "truncated": false,
    "total": 1
  },
  "metaWithoutAsset": {
    "items": [],
    "truncated": false,
    "total": 0
  },
  "unreferencedAssets": {
    "items": [
      {
        "guid": "22222222222222222222222222222222",
        "asset": "Assets/Demo.prefab"
      },
      {
        "guid": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "asset": "Assets/Note.txt"
      }
    ],
    "truncated": false,
    "total": 2
  },
  "builtin": [
    {
      "guid": "0000000000000000e000000000000000",
      "what": "Unity built-in resources"
    },
    {
      "guid": "0000000000000000f000000000000000",
      "what": "Unity built-in extra resources"
    }
  ],
  "passed": false,
  "next": "Fix in Unity (reimport or re-link in the Inspector) or write the suggested guid into the .meta of the right asset; keep the asset path, never edit references in scenes by hand."
}
exit=0
```

The CLI exited with `0` because it completed the audit. Read `passed` to see
whether it found problems. The sorted file inventory and SHA-256 digests were
identical before and after the audit. This report has three findings.

- `dangling` identifies the missing GUID used by `Assets/Demo.prefab`. The
  suggestion points to `Assets/Player.cs` because the script is otherwise
  unreferenced in this scan. Treat suggestions as hypotheses. Check the prefab's
  intended component and the script's tracked metadata before using a candidate.
- `duplicateGuids` shows that `Note.txt` and `NoteCopy.txt` claim the same
  identity. Keep the GUID on the original asset. Restore the other asset's
  own tracked `.meta` if it had one. For a genuinely new copy, let Unity
  assign a fresh identity after removing only the copied `.meta`.
- `assetsWithoutMeta` lists `Loose.txt`. Restore its original `.meta` from
  version control or a backup if the asset had one. For a new asset, Unity can
  generate the `.meta` on import.

## Repair and rerun on a separate copy

For a real project, restore the confirmed original `.meta` alongside its asset.
If the intended script already has a valid GUID that other assets rely on, keep
it and relink the component in the Unity Inspector. Check serialized component
values after relinking. A suggested GUID alone is insufficient evidence to
replace a script's identity.

In this scratch example, `Player.cs` is the intended component and
`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` is its known original GUID. The current
`11111111111111111111111111111111` GUID has no references in the example.
The copy below restores the old script GUID and gives the two new text assets
distinct GUIDs. Run the block from the same scratch directory.

```sh
mkdir repaired
cp -R MyProject repaired/MyProject
(
  cd repaired
  sed 's/^guid: 11111111111111111111111111111111$/guid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' \
    MyProject/Assets/Player.cs.meta > MyProject/Assets/Player.cs.meta.tmp
  mv MyProject/Assets/Player.cs.meta.tmp MyProject/Assets/Player.cs.meta
  sed 's/^guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb$/guid: cccccccccccccccccccccccccccccccc/' \
    MyProject/Assets/Note.txt.meta > MyProject/Assets/NoteCopy.txt.meta
  sed 's/^guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb$/guid: dddddddddddddddddddddddddddddddd/' \
    MyProject/Assets/Note.txt.meta > MyProject/Assets/Loose.txt.meta
  reverseport refs ./MyProject
  printf 'exit=%s\n' "$?"
)
```

<details>
<summary>Repaired audit output</summary>

```text
{
  "unityProject": "/tmp/reverseport-refs-81/repaired/MyProject",
  "summary": {
    "metaFiles": 5,
    "guidsDeclared": 5,
    "references": 1,
    "dangling": 0,
    "duplicateGuids": 0,
    "assetsWithoutMeta": 0,
    "metaWithoutAsset": 0,
    "unreferencedAssets": 4
  },
  "dangling": {
    "items": [],
    "truncated": false,
    "total": 0
  },
  "duplicateGuids": {
    "items": [],
    "truncated": false,
    "total": 0
  },
  "assetsWithoutMeta": {
    "items": [],
    "truncated": false,
    "total": 0
  },
  "metaWithoutAsset": {
    "items": [],
    "truncated": false,
    "total": 0
  },
  "unreferencedAssets": {
    "items": [
      {
        "guid": "22222222222222222222222222222222",
        "asset": "Assets/Demo.prefab"
      },
      {
        "guid": "dddddddddddddddddddddddddddddddd",
        "asset": "Assets/Loose.txt"
      },
      {
        "guid": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "asset": "Assets/Note.txt"
      },
      {
        "guid": "cccccccccccccccccccccccccccccccc",
        "asset": "Assets/NoteCopy.txt"
      }
    ],
    "truncated": false,
    "total": 4
  },
  "builtin": [
    {
      "guid": "0000000000000000e000000000000000",
      "what": "Unity built-in resources"
    },
    {
      "guid": "0000000000000000f000000000000000",
      "what": "Unity built-in extra resources"
    }
  ],
  "passed": true,
  "next": "All GUID references resolve."
}
exit=0
```

</details>

The repaired copy reports `passed: true` with zero dangling GUIDs, duplicate
GUIDs, assets without metadata, and metadata files without an asset.
`unreferencedAssets` is informational. This walkthrough checks the files with
the CLI. Unity import, component behavior and references outside the scanned
text assets require separate verification.
