/-
  L2c: a proposal schedule is consistent. Checks dependencies, exclusive-device serialization
  (allowing hidden / separate-stream launches to overlap), live memory/cache capacity at every
  moment `t : Nat`, and target speedup — proving all hold *if* actual part times do not exceed
  the stated times (the experimental "if"). Includes counterexamples and kernel `decide` tests.
-/
import Discover.Graph
import Discover.Rules
import Discover.Certificate

namespace Discover

/-- A memory/cache buffer of `bytes` live during the half-open interval `[born, freed)`. -/
structure BufLife where
  bytes : Nat
  born : Nat
  freed : Nat

def liveBytes (bs : List BufLife) (t : Nat) : Nat :=
  sumMap (fun b => if b.born ≤ t ∧ t < b.freed then b.bytes else 0) bs

private theorem exists_max_birth (t : Nat) : ∀ {bs : List BufLife},
    (∃ b ∈ bs, b.born ≤ t ∧ t < b.freed) →
    ∃ bm ∈ bs, (bm.born ≤ t ∧ t < bm.freed) ∧ ∀ b ∈ bs, b.born ≤ t ∧ t < b.freed → b.born ≤ bm.born
  | [], ⟨_, hm, _⟩ => nomatch hm
  | b :: r, hex => by
      by_cases hr : ∃ x ∈ r, x.born ≤ t ∧ t < x.freed
      · rcases exists_max_birth t hr with ⟨m, hm, hml, hmax⟩
        by_cases hb : b.born ≤ t ∧ t < b.freed
        · by_cases hle : b.born ≤ m.born
          · exact ⟨m, List.mem_cons_of_mem b hm, hml, fun x hx hxl =>
              (List.mem_cons.mp hx).elim (fun e => e ▸ hle) (fun hxr => hmax x hxr hxl)⟩
          · exact ⟨b, List.mem_cons_self, hb, fun x hx hxl =>
              (List.mem_cons.mp hx).elim (fun e => e ▸ Nat.le_refl b.born)
                (fun hxr => Nat.le_trans (hmax x hxr hxl) (Nat.le_of_not_le hle))⟩
        · exact ⟨m, List.mem_cons_of_mem b hm, hml, fun x hx hxl =>
            (List.mem_cons.mp hx).elim (fun e => False.elim (hb (e ▸ hxl))) (fun hxr => hmax x hxr hxl)⟩
      · rcases hex with ⟨x, hx, hxl⟩
        rcases List.mem_cons.mp hx with rfl | hxr
        · exact ⟨x, List.mem_cons_self, hxl, fun y hy hyl =>
            (List.mem_cons.mp hy).elim (fun e => e ▸ Nat.le_refl x.born) (fun hyr => False.elim (hr ⟨y, hyr, hyl⟩))⟩
        · exact False.elim (hr ⟨x, hxr, hxl⟩)

/-- Memory capacity checked at every buffer birth time holds at **every** moment `t : Nat`. -/
theorem liveBytes_all_times {bs : List BufLife} {cap : Nat}
    (hBirths : ∀ b ∈ bs, liveBytes bs b.born ≤ cap) : ∀ t : Nat, liveBytes bs t ≤ cap := by
  intro t
  by_cases hex : ∃ b ∈ bs, b.born ≤ t ∧ t < b.freed
  · rcases exists_max_birth t hex with ⟨bm, hbm, ⟨hLe, _⟩, hMax⟩
    have hMono : liveBytes bs t ≤ liveBytes bs bm.born :=
      sumMap_mono fun b hb => by
        by_cases hl : b.born ≤ t ∧ t < b.freed
        · have hlt : b.born ≤ bm.born ∧ bm.born < b.freed := ⟨hMax b hb hl, Nat.lt_of_le_of_lt hLe hl.2⟩
          simp [hl, hlt]
        · simp [hl]
    exact Nat.le_trans hMono (hBirths bm hbm)
  · have hZ : ∀ xs : List BufLife, (∀ b ∈ xs, ¬ (b.born ≤ t ∧ t < b.freed)) → liveBytes xs t = 0 := by
      intro xs hN; induction xs with
      | nil => rfl
      | cons u r ih =>
          simp only [liveBytes, sumMap, hN u List.mem_cons_self, ↓reduceIte, Nat.zero_add]
          exact ih fun x hx => hN x (List.mem_cons_of_mem u hx)
    rw [hZ bs fun b hb h => hex ⟨b, hb, h⟩]; exact Nat.zero_le _

/-- Proposal schedule certificate: graph, devices, live memory buffers, starts, stated times, target. -/
structure ProposalCert where
  nodes : Nat
  edges : List (Nat × Nat)
  dev : Array Nat
  exclusiveDev : Array Bool
  hidden : Array Bool
  memCap : Nat
  bufs : List BufLife
  start : Array Nat
  stated : Array Nat
  makespan : Nat
  baseNs : Nat
  percent : Nat

def ProposalCert.graph (c : ProposalCert) : ExecGraph c.nodes :=
  ⟨fun u v => (u.val, v.val) ∈ c.edges,
   deviceSerial (fun x => c.dev[x.val]!) (fun d => c.exclusiveDev[d]! = true) (fun x => c.hidden[x.val]! = true)⟩

def serialPairOk (dev : Array Nat) (excl hidden : Array Bool) (st dur : Array Nat) (u v : Nat) : Bool :=
  if u != v && dev[u]! == dev[v]! && excl[dev[u]!]! && !hidden[u]! && !hidden[v]! then
    decide (st[u]! + dur[u]! ≤ st[v]! ∨ st[v]! + dur[v]! ≤ st[u]!)
  else true

def allSerialAux (dev : Array Nat) (excl hidden : Array Bool) (st dur : Array Nat) (u : Nat) : Nat → Bool
  | 0 => true
  | v + 1 => serialPairOk dev excl hidden st dur u v && allSerialAux dev excl hidden st dur u v

def allSerialOk (n : Nat) (dev : Array Nat) (excl hidden : Array Bool) (st dur : Array Nat) : Nat → Bool
  | 0 => true
  | u + 1 => allSerialAux dev excl hidden st dur u n && allSerialOk n dev excl hidden st dur u

private theorem allSerialAux_spec {dev : Array Nat} {excl hidden : Array Bool} {st dur : Array Nat} {u : Nat} :
    ∀ {k : Nat}, allSerialAux dev excl hidden st dur u k = true →
      ∀ v < k, serialPairOk dev excl hidden st dur u v = true
  | 0, _, _, hv => False.elim (Nat.not_lt_zero _ hv)
  | k + 1, h, v, hv => by
      simp only [allSerialAux, Bool.and_eq_true] at h
      exact (Nat.lt_succ_iff_lt_or_eq.mp hv).elim (allSerialAux_spec h.2 v) (fun e => e ▸ h.1)

private theorem allSerialOk_spec {n : Nat} {dev : Array Nat} {excl hidden : Array Bool} {st dur : Array Nat} :
    ∀ {k : Nat}, allSerialOk n dev excl hidden st dur k = true →
      ∀ u < k, ∀ v < n, serialPairOk dev excl hidden st dur u v = true
  | 0, _, _, hu, _, _ => False.elim (Nat.not_lt_zero _ hu)
  | k + 1, h, u, hu, v, hv => by
      simp only [allSerialOk, Bool.and_eq_true] at h
      exact (Nat.lt_succ_iff_lt_or_eq.mp hu).elim (fun hlt => allSerialOk_spec h.2 u hlt v hv)
        (fun e => e ▸ allSerialAux_spec h.1 v hv)

/-- Check that a proposal schedule respects dependencies, exclusive devices, memory at all times,
    and reaches `+c.percent%` faster than `c.baseNs` under its stated durations. -/
def checkProposal (c : ProposalCert) : Bool :=
  decide (0 < c.nodes) && decide (0 < c.makespan) && decide (0 < c.baseNs) &&
  decide (c.dev.size = c.nodes) && decide (c.hidden.size = c.nodes) &&
  decide (c.start.size = c.nodes) && decide (c.stated.size = c.nodes) &&
  c.edges.all (fun e => decide (e.1 < c.nodes) && decide (e.2 < c.nodes)) &&
  allWithin c.start c.stated c.makespan c.nodes &&
  allEdgesOk c.edges c.start c.stated &&
  allSerialOk c.nodes c.dev c.exclusiveDev c.hidden c.start c.stated c.nodes &&
  c.bufs.all (fun b => decide (liveBytes c.bufs b.born ≤ c.memCap)) &&
  decide (c.makespan * (100 + c.percent) ≤ c.baseNs * 100)

/-- L2c (Proposal consistency): if `checkProposal c = true` and every part's actual time is at
    most its stated time (`hActual`), then the schedule is valid for `(c.graph, actual, c.makespan)`,
    memory fits at every moment `t : Nat`, and the target `+c.percent%` is reached. -/
theorem checkProposal_sound {c : ProposalCert} (hCheck : checkProposal c = true)
    {actual : Fin c.nodes → Nat} (hActual : ∀ u, actual u ≤ c.stated[u.val]!) :
    ValidSchedule c.graph actual (fun u => c.start[u.val]!) c.makespan ∧
    (∀ t : Nat, liveBytes c.bufs t ≤ c.memCap) ∧
    ∃ (hPos : 0 < c.makespan) (hBPos : 0 < c.baseNs),
      targetRate ⟨1, c.baseNs, hBPos⟩ c.percent ≤ ⟨1, c.makespan, hPos⟩ := by
  unfold checkProposal at hCheck
  simp only [Bool.and_eq_true, List.all_eq_true, decide_eq_true_eq] at hCheck
  rcases hCheck with ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨_, hMsPos⟩, hBasePos⟩, _⟩, _⟩, _⟩, _⟩, _⟩, hWin⟩, hEdg⟩, hSer⟩, hMem⟩, hTgt⟩
  have hSchedStated : ValidSchedule c.graph (fun u => c.stated[u.val]!) (fun u => c.start[u.val]!) c.makespan := by
    refine ⟨fun u => allWithin_spec hWin u.val u.isLt,
      fun {u v} hd => of_decide_eq_true (List.all_eq_true.mp hEdg (u.val, v.val) hd),
      fun {u v} hs => ?_⟩
    rcases hs with ⟨hNe, hDev, hExcl, hNu, hNv⟩
    have hP := allSerialOk_spec hSer u.val u.isLt v.val v.isLt
    have hNeV : u.val ≠ v.val := fun e => hNe (Fin.ext e)
    have hHu : c.hidden[u.val]! = false := Bool.eq_false_iff.mpr hNu
    have hHv : c.hidden[v.val]! = false := Bool.eq_false_iff.mpr hNv
    have hBne : (u.val != v.val) = true := bne_iff_ne.mpr hNeV
    have hBeq : (c.dev[u.val]! == c.dev[v.val]!) = true := beq_iff_eq.mpr hDev
    simp only [serialPairOk, hBne, hBeq, hExcl, hHu, hHv, Bool.not_false, Bool.and_self,
      ↓reduceIte, decide_eq_true_eq] at hP
    exact hP
  refine ⟨rule5c_schedule_relax (fun _ _ h => h) (fun _ _ h => h) hActual hSchedStated,
    liveBytes_all_times hMem, hMsPos, hBasePos, ?_⟩
  show 1 * (100 + c.percent) * c.makespan ≤ 1 * (c.baseNs * 100)
  rw [Nat.one_mul, Nat.one_mul, Nat.mul_comm]; exact hTgt

section CounterexamplesAndTestsL2c

/-- Counterexample for L2c's "if" (`hActual`): part 0 stated `50` takes actual `65` (e.g. an
    unthrottled loader slows a neighbour), breaking `start 0 + actual 0 ≤ start 1` (`65 > 50`). -/
theorem l2c_ce_actual_exceeds_stated :
    let G : ExecGraph 2 := ⟨fun u v => u.val = 0 ∧ v.val = 1, fun _ _ => False⟩
    let start : Fin 2 → Nat := fun u => if u.val = 0 then 0 else 50
    let stated : Fin 2 → Nat := fun u => if u.val = 0 then 50 else 40
    let actual : Fin 2 → Nat := fun u => if u.val = 0 then 65 else 40
    ValidSchedule G stated start 90 ∧ ¬ (actual ⟨0, by decide⟩ ≤ stated ⟨0, by decide⟩) ∧
    ¬ ValidSchedule G actual start 90 := by
  refine ⟨⟨fun ⟨u, _⟩ => by dsimp; split <;> omega,
    fun {u v} h => by rcases u with ⟨u, _⟩; rcases v with ⟨v, _⟩; simp at h ⊢; simp [h.1, h.2],
    False.elim⟩, by decide, fun hS => ?_⟩
  have := hS.respects_dep (u := ⟨0, by decide⟩) (v := ⟨1, by decide⟩) ⟨rfl, rfl⟩
  simp at this

/-- Small 4-launch proposal: `0→1` on exclusive device 0 (`[0,50], [50,90]`), concurrent loaders
    `2, 3` on exclusive device 1 (`[0,45], [45,85]`), 3 buffers in `memCap=64`, base `100`, `+10%`. -/
def smallProposalCert : ProposalCert :=
  ⟨4, [(0, 1), (2, 3)], #[0, 0, 1, 1], #[true, true], #[false, false, false, false],
   64, [⟨40, 0, 50⟩, ⟨24, 0, 85⟩, ⟨36, 50, 90⟩], #[0, 50, 0, 45], #[50, 40, 45, 40], 90, 100, 10⟩

theorem smallProposalCert_valid : checkProposal smallProposalCert = true := by decide
theorem smallProposalCert_forged_dep :
    checkProposal { smallProposalCert with start := #[0, 40, 0, 45] } = false := by decide
theorem smallProposalCert_forged_device_overlap :
    checkProposal { smallProposalCert with dev := #[0, 0, 0, 1] } = false := by decide
theorem smallProposalCert_forged_mem :
    checkProposal { smallProposalCert with bufs := [⟨45, 0, 50⟩, ⟨24, 0, 85⟩, ⟨36, 50, 90⟩] } = false := by decide
theorem smallProposalCert_forged_makespan :
    checkProposal { smallProposalCert with makespan := 85 } = false := by decide
theorem smallProposalCert_forged_target :
    checkProposal { smallProposalCert with percent := 15 } = false := by decide

end CounterexamplesAndTestsL2c

end Discover
