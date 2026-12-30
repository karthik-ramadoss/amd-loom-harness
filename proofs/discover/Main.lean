/-
  CLI runner for `Discover.check`. Evaluating `check` via the compiled binary trusts
  Lean's compiler for that single run (no `native_decide`).
-/
import Discover.Certificate
import Discover.LoadAhead
import Discover.Proposal
open Discover

private partial def skipWs (bs : ByteArray) (i : Nat) : Nat :=
  if h : i < bs.size then if bs[i] ≤ 32 then skipWs bs (i + 1) else i else i

private partial def readNatAux (bs : ByteArray) (i acc : Nat) : Nat × Nat :=
  if h : i < bs.size then
    let b := bs[i]
    if 48 ≤ b && b ≤ 57 then readNatAux bs (i + 1) (acc * 10 + (b - 48).toNat) else (acc, i)
  else (acc, i)

private def nextNat (bs : ByteArray) (i : Nat) : Option (Nat × Nat) :=
  let j := skipWs bs i
  if h : j < bs.size then
    let b := bs[j]
    if 48 ≤ b && b ≤ 57 then some (readNatAux bs (j + 1) (b - 48).toNat) else none
  else none

private def readNats (bs : ByteArray) (i : Nat) : Nat → Array Nat → Option (Array Nat × Nat)
  | 0, acc => some (acc, i)
  | k + 1, acc => do let (v, j) ← nextNat bs i; readNats bs j k (acc.push v)

private def readEdges (bs : ByteArray) (i : Nat) : Nat → List (Nat × Nat) → Option (List (Nat × Nat) × Nat)
  | 0, acc => some (acc.reverse, i)
  | k + 1, acc => do let (a, j1) ← nextNat bs i; let (b, j2) ← nextNat bs j1; readEdges bs j2 k ((a, b) :: acc)

private def readWChains (bs : ByteArray) (i : Nat) :
    Nat → List (Nat × List Nat) → Option (List (Nat × List Nat) × Nat)
  | 0, acc => some (acc.reverse, i)
  | k + 1, acc => do
      let (w, j1) ← nextNat bs i
      let (clen, j2) ← nextNat bs j1
      let (ch, j3) ← readNats bs j2 clen (Array.mkEmpty clen)
      readWChains bs j3 k ((w, ch.toList) :: acc)

private partial def readSteps (bs : ByteArray) (v2 : Bool) (n i : Nat) (acc : Array CertStep) :
    Option (Array CertStep) :=
  let j := skipWs bs i
  if j < bs.size then do
    let (ns, j1) ← readNats bs j n (Array.mkEmpty n)
    if v2 then
      let (lim, j2) ← nextNat bs j1
      let (lam, j3) ← nextNat bs j2
      let (k, j4) ← nextNat bs j3
      let (wcs, j5) ← readWChains bs j4 k []
      if j5 > j then readSteps bs true n j5 (acc.push ⟨ns, wcs, lam, lim⟩) else none
    else
      let (clen, j2) ← nextNat bs j1
      let (ch, j3) ← readNats bs j2 clen (Array.mkEmpty clen)
      if j3 > j then readSteps bs false n j3 (acc.push ⟨ns, [(1, ch.toList)], 0, 0⟩) else none
  else some acc

private def parseCert (bs : ByteArray) : Option Cert := do
  let j0 := skipWs bs 0
  let (v2, i0) :=
    if j0 + 1 < bs.size && bs[j0]! == 118 && bs[j0 + 1]! == 50 then (true, j0 + 2) else (false, j0)
  let (h, i1) ← readNats bs i0 5 (Array.mkEmpty 5)
  let (es, i2) ← readEdges bs i1 h[1]! []
  let (ord, i3) ← readNats bs i2 h[0]! (Array.mkEmpty h[0]!)
  let (ch, i4) ← readNats bs i3 h[2]! (Array.mkEmpty h[2]!)
  let steps ← readSteps bs v2 h[0]! i4 (Array.mkEmpty h[3]!)
  some ⟨h[0]!, es, ord.toList, ch.toList, h[3]!, h[4]!, steps⟩

private def readBools (bs : ByteArray) (i : Nat) (k : Nat) (acc : Array Bool) :
    Option (Array Bool × Nat) := do
  let (ns, j) ← readNats bs i k (Array.mkEmpty k)
  some (ns.foldl (fun a v => a.push (v != 0)) acc, j)

private def readStretches (bs : ByteArray) (i : Nat) :
    Nat → Array StretchSpec → Option (Array StretchSpec × Nat)
  | 0, acc => some (acc, i)
  | k + 1, acc => do
      let (t, j1) ← nextNat bs i
      let (w, j2) ← nextNat bs j1
      let (cb, j3) ← nextNat bs j2
      let (uLen, j4) ← nextNat bs j3
      let (us, j5) ← readNats bs j4 uLen (Array.mkEmpty uLen)
      readStretches bs j5 k (acc.push ⟨t, w, us.toList, cb⟩)

private def parseLoadAhead (bs : ByteArray) : Option LoadAheadCert := do
  let (h, i1) ← readNats bs 0 6 (Array.mkEmpty 6)
  let (bufs, i2) ← readNats bs i1 h[0]! (Array.mkEmpty h[0]!)
  let (sts, _) ← readStretches bs i2 h[5]! (Array.mkEmpty h[5]!)
  some ⟨bufs, h[1]!, h[2]!, h[3]!, h[4]!, sts⟩

private def readBufLives (bs : ByteArray) (i : Nat) :
    Nat → List BufLife → Option (List BufLife × Nat)
  | 0, acc => some (acc.reverse, i)
  | k + 1, acc => do
      let (b, j1) ← nextNat bs i
      let (s, j2) ← nextNat bs j1
      let (e, j3) ← nextNat bs j2
      readBufLives bs j3 k (⟨b, s, e⟩ :: acc)

private def parseProposal (bs : ByteArray) : Option ProposalCert := do
  let (h, i1) ← readNats bs 0 8 (Array.mkEmpty 8)
  let (es, i2) ← readEdges bs i1 h[1]! []
  let (dev, i3) ← readNats bs i2 h[0]! (Array.mkEmpty h[0]!)
  let (excl, i4) ← readBools bs i3 h[2]! (Array.mkEmpty h[2]!)
  let (hid, i5) ← readBools bs i4 h[0]! (Array.mkEmpty h[0]!)
  let (st, i6) ← readNats bs i5 h[0]! (Array.mkEmpty h[0]!)
  let (dur, i7) ← readNats bs i6 h[0]! (Array.mkEmpty h[0]!)
  let (bufs, _) ← readBufLives bs i7 h[3]! []
  some ⟨h[0]!, es, dev, excl, hid, h[4]!, bufs, st, dur, h[5]!, h[6]!, h[7]!⟩

def main (args : List String) : IO UInt32 := do
  match args with
  | [path] =>
      let bs ← IO.FS.readBinFile path
      match parseCert bs with
      | none => IO.eprintln "parse error"; return 2
      | some c =>
          let ok := check c
          match checkSummary c with
          | some (tot, base) => IO.println s!"check={ok} nodes={c.nodes} changed={c.changed.length} steps={c.steps.size}/{c.recordedSteps} percent={c.percent} chain_ns={tot} today_ns={base}"
          | none => IO.println s!"check={ok} nodes={c.nodes} changed={c.changed.length} steps={c.steps.size}/{c.recordedSteps} percent={c.percent} (structural check failed)"
          return if ok then 0 else 1
  | ["loadahead", path] =>
      let bs ← IO.FS.readBinFile path
      match parseLoadAhead bs with
      | none => IO.eprintln "parse error"; return 2
      | some c =>
          let ok := checkLoadAhead c
          match checkLoadAheadSummary c with
          | some (lb, tot) => IO.println s!"check={ok} bufs={c.bufSizes.size} stretches={c.stretches.size} percent={c.percent} lb_ns={lb} today_ns={tot}"
          | none => IO.println s!"check={ok} bufs={c.bufSizes.size} stretches={c.stretches.size} percent={c.percent} (structural check failed)"
          return if ok then 0 else 1
  | ["proposal", path] =>
      let bs ← IO.FS.readBinFile path
      match parseProposal bs with
      | none => IO.eprintln "parse error"; return 2
      | some c =>
          let ok := checkProposal c
          IO.println s!"check={ok} nodes={c.nodes} edges={c.edges.length} bufs={c.bufs.length} mem_cap={c.memCap} makespan={c.makespan} base_ns={c.baseNs} percent={c.percent}"
          return if ok then 0 else 1
  | _ => IO.eprintln "usage: check_cert [loadahead|proposal] <path>"; return 2
