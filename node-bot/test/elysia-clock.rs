// Test-only. Restamp the single published summary pointer on a fresh fixture.
// Never run on real data: this intentionally moves the replica clock forward.
use elysia_core::peer::Peer;
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let mut peer = Peer::open(&args[1], args[2].parse().unwrap(), None).unwrap();
    let heads: Vec<_> = peer.live().filter(|(k, _)| *k >= 1 << 63).collect();
    assert_eq!(heads.len(), 1);
    let (key, value) = heads[0];
    peer.write(4_000_000_000_000, key, Some(value)).unwrap();
}
