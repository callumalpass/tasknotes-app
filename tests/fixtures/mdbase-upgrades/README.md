# Captured mdbase upgrades

- `app-custom/task.md`: unchanged type from the live v4.13.7 → v5.0.0-beta.5 custom-profile migration captured by tester `app` (`mig/app/vault-custom/_types/task.md`). `record.json` retains the first CLI query result's path and effective frontmatter; body is a test sentinel, not the original note body.
- `matrix-userfields/task.md`: unchanged type from tester `matrix`'s live v4.13.7 userfields migration (`mig/matrix/evidence/4.13.7-userfields/after-metadata/_types/task.md`), covering text, number, date, boolean and list coercion schemas.
- `older-app-setup-error.txt`: engine setup diagnostic quoted in tester `app`'s APP-01 report. It targets contract rc.5 while the deployed App supports rc.3.

Sources are disposable tester collections, not user vaults. Tests read these documents through the real App type/configuration/model resolver without narrowing the collection schema.

## Fresh v5 rehearsal from #436

`v5-rehearsal/task.md` was generated with `@tasknotes/model@0.3.0-rc.21`, legacy compatibility, filename titles, 12 statuses and custom date fields. The config uses the plugin's `mdbase_type` key and includes Markdown and Bases files. These are synthetic settings modeled on the report.

To reconstruct the pre-setup collection, take the rc.6 contract and both rc.6 schema documents from the vendored `tasknotes.task-0.3.0-rc.20.json` pack. Write each at its manifest target, retaining the schema documents' exact bytes as ordinary files. Use the task type and config here and the 765 records in the migration test. Start without a settings record or setup lock.

The repository test starts after SDK setup. On SDK 0.2.85's pinned Core, the rc.20 pack accepts this fresh fixture. The rc.23 pack reports a conflict on the rc.6 task type before it reaches the two schema files. With its rc.7 seed type in place, rc.23 reports `collection_setup_namespace_conflict` on the older schema bytes. Both checks run before task hydration.

### Run the installer regression against Connect Core

The TaskNotes repository test exercises hydration. The companion `v5-rehearsal/setup_upgrade.rs` exercises the installer against both vendored packs using Core's existing setup-envelope fixture. Run it on a disposable copy of the runtime from the production pin or the proposed Core fix. From the TaskNotes checkout, set `CONNECT_REPO` to the Connect checkout and run the following commands.

```sh
pin=31732b22a4d16d66da93164a4737c15e901a5193
scratch=$(mktemp -d "$PWD/../tasknotes-436.XXXXXXXX")
git -C "$CONNECT_REPO" archive "$pin" runtime | tar -x -C "$scratch"
tests="$scratch/runtime/crates/core/tests"
mkdir "$tests/tasknotes_upgrade"
fixture=tests/fixtures/mdbase-upgrades/v5-rehearsal
cp "$fixture/setup_upgrade.rs" "$tests/tasknotes_upgrade/mod.rs"
cp "$fixture/task.md" "$fixture/mdbase.yaml" "$tests/tasknotes_upgrade/"
for n in 20 23; do
  jq -c . "vendor/mdbase-contracts/tasknotes.task-0.3.0-rc.$n.json" > "$tests/tasknotes_upgrade/rc$n.json"
done
echo 'mod tasknotes_upgrade;' >> "$tests/setup_envelope.rs"
(cd "$scratch/runtime" && cargo test -p mdbn-core --test setup_envelope tasknotes_upgrade)
```

The tests assert the desired upgrade, re-open the setup assessment, and check legacy bindings and task bytes. On the production pin the stock upgrade and unrelated-file protection pass. First-time plugin setup, preservation of a usable plugin type after an older setup, and adoption of the two exact historical schemas are the three failing cases. The live Private UI results and the wider control matrix are in [Connect #2179](https://github.com/mdbase-dev/mdbase-connect/issues/2179).
