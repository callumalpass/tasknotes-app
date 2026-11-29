// Integration cases for mdbn-core's setup_envelope test target.
use super::*;
use mdbn_core::doc::{Document, RecordFormat};
use mdbn_core::packs::{AssessOptions, load_pack};
use mdbn_core::setup::envelope::CollectionSetupTypePack;

const TASK: &str = "_types/task.md";
const SCHEMA: &str = "_schemas/tasknotes/tasknotes-task.schema.json";
const OLD: &str = include_str!("rc20.json");
const CURRENT: &str = include_str!("rc23.json");

fn declaration(json: &str) -> CollectionSetup {
    let provision = mdbn_core::yaml::parse_value(json).unwrap().unwrap();
    let sources = provision.get("resources").unwrap().as_list().unwrap();
    let manifest = provision.get("manifest").unwrap().to_json();
    let pack = load_pack(&manifest, &|path| {
        let row = sources
            .iter()
            .find(|item| item.get("source").and_then(Value::as_str) == Some(path))?;
        row.get("document")?.as_str().map(str::to_owned)
    })
    .unwrap();
    let mut setup = setup();
    setup.application_id = "dev.tasknotes.app".into();
    setup.type_packs.push(CollectionSetupTypePack {
        pack,
        options: AssessOptions {
            installed_by: setup.application_id.clone(),
            ..Default::default()
        },
    });
    setup
}

fn install(f: &mut Fixture, mut setup: CollectionSetup) {
    setup.resolve_installer_targets(&f.state).unwrap();
    let assessment = assess_collection_setup(f, &setup, &clock()).unwrap();
    assert!(
        assessment.applicable,
        "{:?}",
        assessment.type_packs[0]
            .resources
            .iter()
            .filter_map(|r| r.reason.as_ref())
            .collect::<Vec<_>>()
    );
    let (_, ops) = apply_collection_setup(
        f,
        &setup,
        &clock(),
        assessment.collection_revision,
        assessment.assessment_digest,
    )
    .unwrap();
    apply_ops(f, ops, &clock());
    assert!(
        assess_collection_setup(f, &setup, &clock())
            .unwrap()
            .applicable
    );
}

fn plugin_fixture() -> Fixture {
    let old = declaration(OLD);
    let mut f = Fixture::new();
    f.state
        .insert_resource("mdbase.yaml", include_str!("mdbase.yaml"));
    for (index, resource) in old.type_packs[0].pack.resources.iter().enumerate() {
        let path = resource.target.as_str();
        if path == "_contracts/tasknotes.task/0.3.0-rc.6.md" {
            f.state.insert_resource(path, &resource.document);
        } else if path.starts_with("_schemas/tasknotes/") {
            f.file(index as u8, path, &resource.document);
        }
    }
    f.state.insert_resource(TASK, include_str!("task.md"));
    f
}

#[test]
fn stock_install_upgrades_both_schemas_and_type() {
    let mut f = Fixture::new();
    install(&mut f, declaration(OLD));
    install(&mut f, declaration(CURRENT));
    for resource in declaration(CURRENT).type_packs[0]
        .pack
        .resources
        .iter()
        .filter(|r| r.target == TASK || r.target.starts_with("_schemas/tasknotes/"))
    {
        assert_eq!(
            f.state.resource(&resource.target).as_deref(),
            Some(resource.document.as_str())
        );
    }
}

#[test]
fn first_setup_upgrades_plugin_type_and_preserves_legacy_tasks() {
    let mut f = plugin_fixture();
    let mut records = Vec::new();
    for n in 0..765u128 {
        let id = Uuid((1000 + n).to_be_bytes());
        let due = if n < 6 {
            "2025-10-06T22:32"
        } else {
            "2025-10-07"
        };
        let source = format!(
            "---\ntags: [task]\nstatus: legacy-{}\npriority: legacy-high\ndate_due: '{due}'\n---\n",
            n % 12
        );
        f.state
            .insert_record(id, &format!("Tasks/Rehearsal {n}.md"), &source);
        records.push(f.state.record(&id).unwrap());
    }
    install(&mut f, declaration(CURRENT));
    assert_plugin_contract(&f);
    for record in records {
        assert_eq!(f.state.record(&record.id).as_ref(), Some(&record));
    }
}

fn assert_plugin_contract(f: &Fixture) {
    let task = Document::parse(
        f.state.resource(TASK).unwrap().as_ref(),
        RecordFormat::Markdown,
    );
    let contracts = task
        .frontmatter()
        .get("implements")
        .unwrap()
        .as_list()
        .unwrap();
    let current = contracts
        .iter()
        .find(|c| {
            c.get("contract").and_then(Value::as_str) == Some("tasknotes.task")
                && c.get("version").and_then(Value::as_str) == Some("0.3.0-rc.7")
        })
        .expect("the plugin type must implement the contract required by TaskNotes");
    let fields = current.get("fields").unwrap();
    for (field, alias) in [("due", "date_due"), ("scheduled", "date_scheduled")] {
        assert_eq!(fields.get(field).and_then(Value::as_str), Some(alias));
    }
    let schema = task.frontmatter().get("schema").unwrap().to_json();
    for value in ["legacy-11", "legacy-high"] {
        assert!(schema.contains(value), "missing legacy value {value}");
    }
}

#[test]
fn plugin_type_previously_adopted_by_old_setup_upgrades() {
    let mut f = plugin_fixture();
    install(&mut f, declaration(OLD));
    install(&mut f, declaration(CURRENT));
    assert_plugin_contract(&f);
}

#[test]
fn recognises_the_two_exact_predecessor_schemas() {
    let mut f = plugin_fixture();
    let current = declaration(CURRENT);
    let seed = current.type_packs[0]
        .pack
        .resources
        .iter()
        .find(|r| r.target == TASK)
        .unwrap();
    f.state.insert_resource(TASK, &seed.document);
    install(&mut f, declaration(CURRENT));
    for r in declaration(CURRENT).type_packs[0]
        .pack
        .resources
        .iter()
        .filter(|r| r.target.starts_with("_schemas/tasknotes/"))
    {
        assert_eq!(
            f.state.resource(&r.target).as_deref(),
            Some(r.document.as_str())
        );
    }
}

#[test]
fn unrelated_ordinary_schema_still_blocks_setup() {
    let mut f = Fixture::new();
    f.file(1, SCHEMA, "{\"description\":\"User-authored checks\"}");
    let mut setup = declaration(CURRENT);
    setup.resolve_installer_targets(&f.state).unwrap();
    let error = assess_collection_setup(&f, &setup, &clock()).unwrap_err();
    assert_eq!(error.code, "collection_setup_namespace_conflict");
    assert!(error.message.contains(SCHEMA));
    assert!(f.state.file(&id(1)).is_some());
}
