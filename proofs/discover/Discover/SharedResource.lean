/-
  L2d: launches overlapping in a stretch `[t0, t1]` share a resource of aggregate rate at most `R`
  units per `unitNs` (`k >= 0` only; no measured contention constant enters any theorem).
  Includes L2d(a), L2d(b) with chain `max`, multi-stretch step sum, counterexamples for every
  hypothesis, and a kernel-checked certificate with rejected forgeries.
-/
import Discover.Graph
import Discover.Rules
import Discover.Certificate

namespace Discover

/-- Launch `u` executes entirely within stretch `[t0, t1]`. -/
abbrev InStretch (dur start : Fin n → Nat) (t0 t1 : Nat) (u : Fin n) : Prop :=
  t0 ≤ start u ∧ start u + dur u ≤ t1

/-- A shared resource delivering at most `R` units per `unitNs` over `[t0, t1]`,
    regardless of how launches overlap (`k ≥ 0`). -/
structure SharedResourceCap (n t0 t1 R unitNs : Nat) where
  served : Fin n → Nat
  rate_bound : ∀ xs : List (Fin n), xs.Nodup → listSum served xs * unitNs ≤ R * (t1 - t0)

private theorem listSum_mono_in {f g : Fin n → Nat} :
    ∀ {xs : List (Fin n)}, (∀ u ∈ xs, f u ≤ g u) → listSum f xs ≤ listSum g xs
  | [], _ => Nat.le_refl 0
  | u :: _, h => Nat.add_le_add (h u List.mem_cons_self)
      (listSum_mono_in fun v hv => h v (List.mem_cons_of_mem u hv))

/-- L2d(a) (Shared resource, exact cross-multiplied): whatever overlaps among duplicate-free
    launches `xs` inside `[t0, t1]`, `listSum dem xs * unitNs ≤ R * (t1 - t0)`. -/
theorem l2d_shared_resource {dur start dem : Fin n → Nat} {t0 t1 R unitNs : Nat}
    (cap : SharedResourceCap n t0 t1 R unitNs) {xs : List (Fin n)} (hNd : xs.Nodup)
    (hIn : ∀ u ∈ xs, InStretch dur start t0 t1 u)
    (hDem : ∀ u ∈ xs, InStretch dur start t0 t1 u → dem u ≤ cap.served u) :
    listSum dem xs * unitNs ≤ R * (t1 - t0) :=
  rule2_rate (listSum_mono_in fun u hu => hDem u hu (hIn u hu)) (cap.rate_bound xs hNd)

/-- L2d(a) whole-ns floor bound: `(listSum dem xs * unitNs) / R ≤ t1 - t0`. -/
theorem l2d_shared_resource_floor {dur start dem : Fin n → Nat} {t0 t1 R unitNs : Nat}
    (cap : SharedResourceCap n t0 t1 R unitNs) {xs : List (Fin n)} (hNd : xs.Nodup)
    (hIn : ∀ u ∈ xs, InStretch dur start t0 t1 u)
    (hDem : ∀ u ∈ xs, InStretch dur start t0 t1 u → dem u ≤ cap.served u) :
    (listSum dem xs * unitNs) / R ≤ t1 - t0 :=
  Nat.div_le_of_le_mul (l2d_shared_resource cap hNd hIn hDem)

/-- L2d(a) whole-ns ceiling bound (for `0 < R`). -/
theorem l2d_shared_resource_ceil {dur start dem : Fin n → Nat} {t0 t1 R unitNs : Nat}
    (hR : 0 < R) (cap : SharedResourceCap n t0 t1 R unitNs) {xs : List (Fin n)} (hNd : xs.Nodup)
    (hIn : ∀ u ∈ xs, InStretch dur start t0 t1 u)
    (hDem : ∀ u ∈ xs, InStretch dur start t0 t1 u → dem u ≤ cap.served u) :
    (listSum dem xs * unitNs + R - 1) / R ≤ t1 - t0 :=
  rule2_rate_ceil hR (l2d_shared_resource cap hNd hIn hDem)

private theorem chain_in_stretch_aux {G : ExecGraph n} {dur lb start : Fin n → Nat} {T t0 t1 : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v) :
    ∀ (u : Fin n) (rest : List (Fin n)),
      IsChain G.dep (u :: rest) → (∀ v ∈ u :: rest, InStretch dur start t0 t1 v) →
      start u + listSum lb (u :: rest) ≤ t1
  | u, [], _, hIn => by
      simp only [listSum, Nat.add_zero]
      exact Nat.le_trans (Nat.add_le_add_left (hLb u) (start u)) (hIn u List.mem_cons_self).2
  | u, v :: rest, ⟨hDep, hRest⟩, hIn => by
      have ih := chain_in_stretch_aux hSched hLb v rest hRest
        fun w hw => hIn w (List.mem_cons_of_mem u hw)
      have h1 : start u + lb u ≤ start v :=
        Nat.le_trans (Nat.add_le_add_left (hLb u) (start u)) (hSched.respects_dep hDep)
      have h2 := Nat.add_le_add_right h1 (listSum lb (v :: rest))
      rw [Nat.add_assoc] at h2
      exact Nat.le_trans h2 ih

/-- Chain bound inside a stretch `[t0, t1]`: any valid chain whose launches run inside `[t0, t1]`
    takes at least `listSum lb c ≤ t1 - t0`. -/
theorem chain_in_stretch {G : ExecGraph n} {dur lb start : Fin n → Nat} {T t0 t1 : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    {c : List (Fin n)} (hChain : IsChain G.dep c) (hIn : ∀ v ∈ c, InStretch dur start t0 t1 v) :
    listSum lb c ≤ t1 - t0 := by
  cases c with
  | nil => exact Nat.zero_le _
  | cons u rest =>
      have hEnd := chain_in_stretch_aux hSched hLb u rest hChain hIn
      have hSt := (hIn u List.mem_cons_self).1
      omega

/-- L2d(b) (Combined chain + shared resource, cross-multiplied): a stretch takes at least the
    larger of its chain lower bound and its shared-resource demand / `R`, whatever overlaps. -/
theorem l2d_stretch_max_mul {G : ExecGraph n} {dur lb start dem : Fin n → Nat} {T t0 t1 R unitNs : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    {c xs : List (Fin n)} (hChain : IsChain G.dep c) (hInC : ∀ v ∈ c, InStretch dur start t0 t1 v)
    (cap : SharedResourceCap n t0 t1 R unitNs) (hNd : xs.Nodup)
    (hInX : ∀ u ∈ xs, InStretch dur start t0 t1 u)
    (hDem : ∀ u ∈ xs, InStretch dur start t0 t1 u → dem u ≤ cap.served u) :
    max (listSum lb c * R) (listSum dem xs * unitNs) ≤ R * (t1 - t0) := by
  have h1 : listSum lb c * R ≤ R * (t1 - t0) := by
    rw [Nat.mul_comm]; exact Nat.mul_le_mul_left R (chain_in_stretch hSched hLb hChain hInC)
  exact Nat.max_le.mpr ⟨h1, l2d_shared_resource cap hNd hInX hDem⟩

/-- L2d(b) whole-ns form: `max (listSum lb c) ((listSum dem xs * unitNs) / R) ≤ t1 - t0`. -/
theorem l2d_stretch_max_bound {G : ExecGraph n} {dur lb start dem : Fin n → Nat} {T t0 t1 R unitNs : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    {c xs : List (Fin n)} (hChain : IsChain G.dep c) (hInC : ∀ v ∈ c, InStretch dur start t0 t1 v)
    (cap : SharedResourceCap n t0 t1 R unitNs) (hNd : xs.Nodup)
    (hInX : ∀ u ∈ xs, InStretch dur start t0 t1 u)
    (hDem : ∀ u ∈ xs, InStretch dur start t0 t1 u → dem u ≤ cap.served u) :
    max (listSum lb c) ((listSum dem xs * unitNs) / R) ≤ t1 - t0 :=
  Nat.max_le.mpr ⟨chain_in_stretch hSched hLb hChain hInC, l2d_shared_resource_floor cap hNd hInX hDem⟩

/-- Non-overlapping ordered stretches inside `[0, T]` sum to at most `T`. -/
def OrderedStretches (lo hi : Nat) : List (Nat × Nat) → Prop
  | [] => lo ≤ hi
  | (a, b) :: rest => lo ≤ a ∧ a ≤ b ∧ OrderedStretches b hi rest

private theorem ordered_le : ∀ {lo hi : Nat} {ss : List (Nat × Nat)}, OrderedStretches lo hi ss → lo ≤ hi
  | _, _, [], h => h
  | _, _, (_, _) :: _, ⟨h1, h2, hR⟩ => Nat.le_trans h1 (Nat.le_trans h2 (ordered_le hR))

theorem sum_stretches_le : ∀ {lo hi : Nat} {ss : List (Nat × Nat)},
    OrderedStretches lo hi ss → sumMap (fun s => s.2 - s.1) ss ≤ hi - lo
  | _, _, [], _ => Nat.zero_le _
  | _, _, (_, _) :: _, ⟨h1, h2, hR⟩ => by
      have ih := sum_stretches_le hR; have hB := ordered_le hR; simp only [sumMap]; omega

section CounterexamplesL2d

/-- Counterexample 1 (launch with demand outside the stretch): stretch `[10, 20]` (`R=10`, `unitNs=1`,
    capacity `100`). Launch 0 runs `[0, 15]` (starts outside at `0 < 10`), drawing `60` before `10`
    and `60` inside `[10, 20]` (total demand `120`); launch 1 runs `[10, 20]` with demand `40`.
    `SharedResourceCap` holds (`60 + 40 ≤ 100`), yet total demand `160` exceeds `10 * 10 = 100`. -/
theorem l2d_ce_outside_stretch :
    let u0 : Fin 2 := ⟨0, by decide⟩; let u1 : Fin 2 := ⟨1, by decide⟩
    let dur : Fin 2 → Nat := fun u => if u.val = 0 then 15 else 10
    let start : Fin 2 → Nat := fun u => if u.val = 0 then 0 else 10
    let dem : Fin 2 → Nat := fun u => if u.val = 0 then 120 else 40
    let served : Fin 2 → Nat := fun u => if u.val = 0 then 60 else 40
    (∀ xs : List (Fin 2), xs.Nodup → listSum served xs * 1 ≤ 10 * (20 - 10)) ∧
    InStretch dur start 10 20 u1 ∧ ¬ InStretch dur start 10 20 u0 ∧
    (20 - 10) < (listSum dem [u0, u1] * 1) / 10 := by
  refine ⟨fun xs hNd => ?_, by decide, fun h => by have := h.1; simp at this, by decide⟩
  have hSub : ∀ ys : List (Fin 2), ys.Nodup → listSum (fun u : Fin 2 => if u.val = 0 then 60 else 40) ys ≤ 100 := by
    intro ys hY; match ys with
    | [] => simp [listSum]
    | [⟨0, _⟩] => simp [listSum]
    | [⟨1, _⟩] => simp [listSum]
    | [⟨0, _⟩, ⟨1, _⟩] => simp [listSum]
    | [⟨1, _⟩, ⟨0, _⟩] => simp [listSum]
    | ⟨0, _⟩ :: ⟨0, _⟩ :: _ => exact False.elim ((List.nodup_cons.mp hY).1 List.mem_cons_self)
    | ⟨1, _⟩ :: ⟨1, _⟩ :: _ => exact False.elim ((List.nodup_cons.mp hY).1 List.mem_cons_self)
    | ⟨0, _⟩ :: ⟨1, _⟩ :: ⟨0, _⟩ :: _ => exact False.elim ((List.nodup_cons.mp hY).1 (List.mem_cons_of_mem _ List.mem_cons_self))
    | ⟨0, _⟩ :: ⟨1, _⟩ :: ⟨1, _⟩ :: _ => exact False.elim ((List.nodup_cons.mp (List.nodup_cons.mp hY).2).1 List.mem_cons_self)
    | ⟨1, _⟩ :: ⟨0, _⟩ :: ⟨0, _⟩ :: _ => exact False.elim ((List.nodup_cons.mp (List.nodup_cons.mp hY).2).1 List.mem_cons_self)
    | ⟨1, _⟩ :: ⟨0, _⟩ :: ⟨1, _⟩ :: _ => exact False.elim ((List.nodup_cons.mp hY).1 (List.mem_cons_of_mem _ List.mem_cons_self))
  have := hSub xs hNd; omega

/-- Counterexample 2 (rate `R` is not an upper limit): launch 0 runs inside `[0, 10]` moving `150`
    units at true rate `15`. Claiming `R = 10` fails `rate_bound` and overstates `150 / 10 = 15 > 10`. -/
theorem l2d_ce_rate_not_upper :
    let u0 : Fin 1 := ⟨0, by decide⟩
    InStretch (fun _ => 10) (fun _ => 0) 0 10 u0 ∧
    150 * 1 ≤ 15 * (10 - 0) ∧ ¬ (150 * 1 ≤ 10 * (10 - 0)) ∧ (10 - 0) < (150 * 1) / 10 := by decide

/-- Counterexamples for `hNd` (duplicate launch counted twice) and `hChain` (missing edge). -/
theorem l2d_ce_dup_and_chain :
    let u0 : Fin 1 := ⟨0, by decide⟩
    let G2 : ExecGraph 2 := ⟨fun _ _ => False, fun _ _ => False⟩
    let c2 : List (Fin 2) := [⟨0, by decide⟩, ⟨1, by decide⟩]
    (¬ [u0, u0].Nodup ∧ 60 * 1 ≤ 10 * 10 ∧ 10 < (listSum (fun _ => 60) [u0, u0] * 1) / 10) ∧
    (ValidSchedule G2 (fun _ => 50) (fun _ => 0) 50 ∧ ¬ IsChain G2.dep c2 ∧ 50 < listSum (fun _ => 50) c2) :=
  ⟨⟨by decide, by decide, by decide⟩, ⟨⟨fun _ => by decide, False.elim, False.elim⟩, fun ⟨h, _⟩ => h, by decide⟩⟩

end CounterexamplesL2d

/-- Small whole-number certificate for L2d: one stretch with chain lower bounds and overlapping
    launches sharing a resource of rate `≤ rate` per `unitNs`. -/
structure SharedCert where
  nodes : Nat
  edges : List (Nat × Nat)
  rate : Nat
  unitNs : Nat
  baseNs : Nat
  percent : Nat
  lb : Array Nat
  dem : Array Nat
  chain : List Nat
  launches : List Nat

def SharedCert.graph (c : SharedCert) : ExecGraph c.nodes :=
  ⟨fun u v => (u.val, v.val) ∈ c.edges, fun _ _ => False⟩

def checkSharedSummary (c : SharedCert) : Option Nat :=
  let adj := buildAdj c.nodes c.edges
  if 0 < c.nodes && 0 < c.rate && c.lb.size == c.nodes && c.dem.size == c.nodes &&
     c.edges.all (fun e => decide (e.1 < c.nodes) && decide (e.2 < c.nodes)) &&
     chainOk c.nodes adj c.chain &&
     c.launches.all (fun u => decide (u < c.nodes)) && nodupNat c.launches then
    some (max (sumNodes c.lb c.chain) ((sumNodes c.dem c.launches * c.unitNs) / c.rate))
  else none

def checkShared (c : SharedCert) : Bool :=
  match checkSharedSummary c with
  | some b => decide (c.baseNs * 100 < b * (100 + c.percent))
  | none => false

private theorem chainOk_isChain {c : SharedCert} {adj : Array (List Nat)}
    (hAdj : ∀ a < c.nodes, ∀ b ∈ adj[a]!, (a, b) ∈ c.edges) :
    ∀ {xs : List Nat}, chainOk c.nodes adj xs = true → IsChain c.graph.dep (toFinChain c.nodes xs)
  | [], _ => trivial
  | [u], h => by simp [toFinChain, of_decide_eq_true h, IsChain]
  | u :: v :: r, h => by
      simp only [chainOk, Bool.and_eq_true, decide_eq_true_eq] at h
      have hv := chainOk_all_lt h.2 v List.mem_cons_self
      rcases List.any_eq_true.mp h.1.2 with ⟨w, hw, hwe⟩
      have ih := chainOk_isChain hAdj h.2
      simp only [toFinChain, h.1.1, hv, ↓reduceDIte, IsChain] at ih ⊢
      exact ⟨hAdj u h.1.1 v (beq_iff_eq.mp hwe ▸ hw), ih⟩

/-- Soundness of `checkShared`: if `checkShared c = true`, no valid schedule with stretch `[t0, t1]`
    containing `c.chain` and `c.launches` under `SharedResourceCap` reaches `+c.percent%` faster
    than `c.baseNs`, whatever overlaps. -/
theorem checkShared_sound {c : SharedCert} (hCheck : checkShared c = true)
    {dur start : Fin c.nodes → Nat} {T t0 t1 : Nat}
    (hSched : ValidSchedule c.graph dur start T)
    (hLb : ∀ u, c.lb[u.val]! ≤ dur u)
    (hInC : ∀ u ∈ toFinChain c.nodes c.chain, InStretch dur start t0 t1 u)
    (cap : SharedResourceCap c.nodes t0 t1 c.rate c.unitNs)
    (hInX : ∀ u ∈ toFinChain c.nodes c.launches, InStretch dur start t0 t1 u)
    (hDem : ∀ u ∈ toFinChain c.nodes c.launches, InStretch dur start t0 t1 u → c.dem[u.val]! ≤ cap.served u) :
    c.baseNs * 100 < (t1 - t0) * (100 + c.percent) := by
  unfold checkShared at hCheck
  cases hS : checkSharedSummary c with
  | none => rw [hS] at hCheck; cases hCheck
  | some b =>
      rw [hS] at hCheck
      have hCmp : c.baseNs * 100 < b * (100 + c.percent) := of_decide_eq_true hCheck
      unfold checkSharedSummary at hS; dsimp only at hS; split at hS
      · next hOk =>
          cases hS
          simp only [Bool.and_eq_true, List.all_eq_true, decide_eq_true_eq] at hOk
          have hChOk := hOk.1.1.2
          have hCh := chainOk_isChain (fun _ ha _ hb => buildAdj_spec ha hb) hChOk
          have hNd := toFinChain_nodup hOk.1.2 hOk.2
          have hBnd := l2d_stretch_max_bound hSched hLb hCh hInC cap hNd hInX hDem
          rw [← sumNodes_eq c.lb (chainOk_all_lt hChOk), ← sumNodes_eq c.dem hOk.1.2] at hBnd
          exact Nat.lt_of_lt_of_le hCmp (Nat.mul_le_mul_right _ hBnd)
      · cases hS

section InventedSharedCertTests

/-- Small invented L2d cert: 3 launches (`0→1` chain `lb=[30,30]`, parallel launch `2` `lb=20`),
    overlapping demands `[40,40,40]` at `R=1, unitNs=1` -> resource bound `120` beats chain `60`.
    Base `130`: `+10%` excluded (`13000 < 120*110`), `+5%` open. -/
def smallSharedCert : SharedCert :=
  ⟨3, [(0, 1)], 1, 1, 130, 10, #[30, 30, 20], #[40, 40, 40], [0, 1], [0, 1, 2]⟩

theorem smallSharedCert_valid : checkShared smallSharedCert = true := by decide
theorem smallSharedCert_chain_wins :
    checkShared { smallSharedCert with lb := #[70, 60, 20], dem := #[20, 20, 20], baseNs := 135 } = true := by decide
theorem smallSharedCert_forged_dup_launch :
    checkShared { smallSharedCert with launches := [0, 1, 2, 2] } = false := by decide
theorem smallSharedCert_forged_broken_chain :
    checkShared { smallSharedCert with chain := [0, 2] } = false := by decide
theorem smallSharedCert_forged_oob_launch :
    checkShared { smallSharedCert with launches := [0, 1, 5] } = false := by decide
theorem smallSharedCert_forged_zero_rate :
    checkShared { smallSharedCert with rate := 0 } = false := by decide
theorem smallSharedCert_open_5pct :
    checkShared { smallSharedCert with percent := 5 } = false := by decide
theorem smallSharedCert_forged_low_demand :
    checkShared { smallSharedCert with dem := #[40, 40, 10] } = false := by decide

end InventedSharedCertTests

end Discover
