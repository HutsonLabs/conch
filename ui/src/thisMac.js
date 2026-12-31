// This Mac in the touch app, pure (ui/test/thisMac.test.js): the iPad app on
// an Apple silicon Mac reaches the Mac it runs on through a conch-server the
// person starts there, never over SSH (src-tauri/src/remote/this_mac.rs). To
// the rest of the page it is one more server, whose descriptor names a
// reserved host. thisMacSheet.js draws the sheet.

/// The reserved host (this_mac.rs HOST).
export const THIS_MAC_HOST = "this-mac.invalid";

/// What it is called wherever a server's name or address is shown.
export const THIS_MAC = "This Mac";

export const thisMacConn = () => ({ host: THIS_MAC_HOST, user: null, port: null });

export const isThisMac = (conn) => conn?.host === THIS_MAC_HOST;

/// Where "No project" on This Mac leaves the terminals: its home folder. The
/// server reads no path as that (conch-server term.rs).
export const thisMacHome = () => ({ id: null, path: null, connection: thisMacConn() });

/// Whether Add server starts with This Mac: the backend says the app is on a
/// Mac it can't use by itself (`status`, the `this_mac` command's answer), and
/// it isn't among the saved servers yet.
export const offersThisMac = (status, servers = []) => !!status?.available && !servers.some(isThisMac);

/// The sheet: `{ text, command, paste, connect }`. `connect`: whether Connect
/// is on, given what is `pasted`. One already linked needs nothing pasted.
export function thisMacView(status, pasted = "") {
  const linked = !!status?.linked;
  return {
    text: status?.error
      ? `Conch couldn't read its key on this Mac, so it can't be set up yet: ${status.error}`
      : linked
      ? "This Mac is set up. Keep conch-server running in Terminal, then connect."
      : "Conch runs your shells, files and git through conch-server on this Mac. The connection never leaves the Mac, and is encrypted. Run the command below and leave it running; Conch connects by itself.",
    command: status?.command ?? "",
    paste: linked ? "Only if you set it up again" : "Only if Conch doesn't connect by itself",
    connect: linked || !!String(pasted).trim(),
  };
}
