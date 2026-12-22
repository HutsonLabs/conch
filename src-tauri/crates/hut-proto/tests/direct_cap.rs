//! CD4: the `direct` capability exists and is named `direct` on the wire.

use hut_proto::caps::Cap;

#[test]
fn direct_cap_is_named_direct() {
    assert_eq!(Cap::Direct.name(), "direct");
}
