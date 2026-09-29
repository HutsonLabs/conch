// Real language servers, through the whole path a workspace uses: the
// toolpath search, the launch (bun standing in for a missing node), and
// the initialize handshake. Ignored by default — it needs the servers
// installed — and run by hand on a host that has them, e.g. a Linux
// container after the install recipes (ui/src/lspStatus.js PORTABLE):
//
//   HUT_REAL_LSP="rust-analyzer;pyright-langserver --stdio" \
//     cargo test -p hut-core --test lsp_real -- --ignored --nocapture
//
// HUT_REAL_LSP is `;`-separated launch commands, as ui/src/lspStatus.js
// launchFor builds them.

use std::sync::Arc;

use hut_core::lsp::Lsp;
use serde_json::Value;

struct Quiet;
impl hut_core::EventSink for Quiet {
    fn emit(&self, _: &str, _: Value) {}
}

#[test]
#[ignore]
fn each_named_server_launches_and_completes_the_handshake() {
    let list = std::env::var("HUT_REAL_LSP").expect("HUT_REAL_LSP: the servers to try");
    let root = std::env::temp_dir().join(format!("hut-real-lsp-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.txt"), "hello\n").unwrap();
    let root = root.to_string_lossy().into_owned();
    let lsp = Lsp::new(Arc::new(Quiet));
    let mut failed = Vec::new();
    for cmd in list.split(';').map(str::trim).filter(|c| !c.is_empty()) {
        let argv: Vec<String> = cmd.split_whitespace().map(String::from).collect();
        // The probe is what decides whether a workspace installs the server
        // or launches it: it has to agree with the launch.
        let probed = hut_core::toolpath::probe(&argv[0]);
        let status = lsp.start(&root, &argv);
        println!("{cmd}: probe {probed} ({:?}), {status}", hut_core::toolpath::resolve(&argv[0]));
        if status["state"] != "ready" || !probed {
            failed.push(format!("{cmd}: probe {probed}, {status}"));
        }
    }
    lsp.shutdown();
    assert!(failed.is_empty(), "not ready:\n{}", failed.join("\n"));
}
