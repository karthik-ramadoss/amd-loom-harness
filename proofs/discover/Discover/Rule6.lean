/-
  Stage 5 (Rule 6 — enabling changes): explicit monotonicity assumptions for 6a, 6b, 6c,
  the certified memory frontier, and small kernel-checked (`decide`) counterexamples
  showing each assumption is necessary.
-/
import Discover.Rule5
import Discover.Graph
import Discover.Rules

namespace Discover

/-- Change `a` opens the way for `b` toward `target` (over base set `S`) when some version
    using `b` reaches `target` with `{a, b}` available, and none reaches `target` with `b` alone. -/
def OpensWay (P : Problem Change Version) (S : ChangeSet Change) (a b : Change) (target : Rate) : Prop :=
  (∃ x, Feasible P (Insert a (Insert b S)) x ∧ P.uses x b ∧ target ≤ P.speed (Insert a (Insert b S)) x) ∧
  (∀ x, Feasible P (Insert b S) x → ¬ (target ≤ P.speed (Insert b S) x))

/-- Restrict problem `P` to versions whose device bytes `bytesAt x t` never exceed capacity `C`
    at any moment `t` (using extra room is optional and costs nothing). -/
def withCapacity (P : Problem Change Version) (bytesAt : Version → Nat → Nat)
    (C : Nat) : Problem Change Version where
  uses := P.uses
  constraints S x := P.constraints S x ∧ ∀ t, bytesAt x t ≤ C
  speed := P.speed

/-- Rule 6a (Relaxing a limit): raising capacity from `C` to `C' ≥ C` keeps every feasible
    version feasible with the exact same speed, assuming extra room is optional and free. -/
theorem rule6a_relax_capacity (P : Problem Change Version) (bytesAt : Version → Nat → Nat)
    {C C' : Nat} (hCC : C ≤ C') (S : ChangeSet Change) :
    (∀ x, Feasible (withCapacity P bytesAt C) S x →
      Feasible (withCapacity P bytesAt C') S x) ∧
    (∀ x, (withCapacity P bytesAt C).speed S x = (withCapacity P bytesAt C').speed S x) :=
  ⟨fun _ ⟨⟨hP, hCap⟩, hU⟩ => ⟨⟨hP, fun t => Nat.le_trans (hCap t) hCC⟩, hU⟩, fun _ => rfl⟩

section Counterexample6a

/-- Making room costs +2 ns (e.g. smaller format or reloading): `false` is the 10 ns baseline
    leaving `makeRoom` out; `true` uses `makeRoom` and takes 12 ns. -/
def costlyRoomProblem : Problem Unit Bool where
  uses b _ := b = true
  constraints _ _ := True
  speed _ b := if b then ⟨1, 12, by decide⟩ else ⟨1, 10, by decide⟩

/-- Counterexample for 6a: when extra room requires a change that costs time, fixing that
    change as used (`U = {()}`) removes the old version `false` and makes every surviving
    version strictly slower than before (`1/12 < 1/10`). -/
theorem rule6a_ce_costly_room :
    let all : ChangeSet Unit := fun _ => True
    Feasible costlyRoomProblem EmptySet false ∧
    ¬ Subtree costlyRoomProblem all all false ∧
    ∀ x, Subtree costlyRoomProblem all all x →
      costlyRoomProblem.speed all x < costlyRoomProblem.speed EmptySet false := by
  refine ⟨⟨trivial, fun _ h => Bool.noConfusion h⟩, fun ⟨_, hU⟩ => Bool.noConfusion (hU () trivial), ?_⟩
  intro x ⟨_, hU⟩
  cases x with
  | false => exact Bool.noConfusion (hU () trivial)
  | true => exact show 1 * 10 < 1 * 12 by decide

end Counterexample6a

private theorem sumMap_partition {α : Type} (size : α → Nat) (keep : α → Bool) :
    ∀ xs : List α,
      sumMap (fun i => if keep i then size i else 0) xs +
      sumMap (fun i => if keep i then 0 else size i) xs = sumMap size xs
  | [] => rfl
  | a :: rest => by
      have ih := sumMap_partition size keep rest
      simp only [sumMap]
      cases keep a <;> simp <;> omega

/-- Each of today's `r` distinct resident items is counted once: kept + freed equals total resident bytes. -/
theorem sumFin_partition {r : Nat} (size : Fin r → Nat) (keep : Fin r → Bool) :
    sumFin (fun i => if keep i then size i else 0) +
    sumFin (fun i => if keep i then 0 else size i) = sumFin size :=
  sumMap_partition size keep (List.finRange r)

/-- Rule 6b (Minimum bytes to free): today holds `r` distinct resident items (each counted once)
    with `F` free bytes (capacity `sumFin size + F`). If **every** version reaching the target
    needs at least `M` new bytes at the same moment as its kept residents, then each such
    version frees at least `M - F` bytes of today's residents. -/
theorem rule6b_must_free {Version : Type} {r F M : Nat}
    (size : Fin r → Nat) (kept : Version → Fin r → Bool)
    (newBytes : Version → Nat) (reaches : Version → Prop)
    (hCap : ∀ x, reaches x →
      sumFin (fun i => if kept x i then size i else 0) + newBytes x ≤ sumFin size + F)
    (hNeed : ∀ x, reaches x → M ≤ newBytes x) :
    ∀ x, reaches x → M - F ≤ sumFin (fun i => if kept x i then 0 else size i) := by
  intro x hx
  have hPart := sumFin_partition size (kept x)
  have hC := hCap x hx
  have hN := hNeed x hx
  omega

/-- Counterexample for 6b (`M` taken from one good version instead of all): residents `[2, 8]`
    (total 10), `F = 2` free (capacity 12). Good version 1 needs `M = 10` new bytes and frees 10;
    version 2 also reaches the target with `new = 4`, keeping 8 and freeing only `2 < M - F = 8`. -/
theorem rule6b_ce_single_good :
    let size : Fin 2 → Nat := fun i => if i.val = 0 then 2 else 8
    let keep1 : Fin 2 → Bool := fun _ => false
    let keep2 : Fin 2 → Bool := fun i => i.val = 1
    let free := 2
    sumFin (fun i => if keep1 i then size i else 0) + 10 ≤ sumFin size + free ∧
    sumFin (fun i => if keep2 i then size i else 0) + 4 ≤ sumFin size + free ∧
    sumFin (fun i => if keep2 i then 0 else size i) < 10 - free := by decide

/-- Capacity `B` is sufficient to reach `target` across placement options `Opt` under durations
    `dur` if some option fits in `B` bytes at every moment and has a valid schedule reaching `target`. -/
def MemorySufficient {Opt : Type} (graph : Opt → ExecGraph n) (dur : Opt → Fin n → Nat)
    (bytesAt : Opt → Nat → Nat) (tok : Opt → Nat) (target : Rate) (B : Nat) : Prop :=
  ∃ (o : Opt) (start : Fin n → Nat) (T : Nat) (hPos : 0 < T),
    (∀ t, bytesAt o t ≤ B) ∧ ValidSchedule (graph o) (dur o) start T ∧ target ≤ ⟨tok o, T, hPos⟩

/-- Rule 6c (Memory monotonicity): under the same execution graph, same bytes, same placement
    options, fixed or freely chosen valid schedule order, and **no part taking longer than before**
    (`∀ o u, dur' o u ≤ dur o u`), if `B` bytes suffice to reach `target` before, `B` bytes still
    suffice after. Proved directly from `rule5c_schedule_relax`. -/
theorem rule6c_faster_memory {Opt : Type} {graph : Opt → ExecGraph n}
    {dur dur' : Opt → Fin n → Nat} {bytesAt : Opt → Nat → Nat} {tok : Opt → Nat}
    {target : Rate} {B : Nat}
    (hNoSlower : ∀ o u, dur' o u ≤ dur o u)
    (hSuff : MemorySufficient graph dur bytesAt tok target B) :
    MemorySufficient graph dur' bytesAt tok target B := by
  rcases hSuff with ⟨o, start, T, hPos, hMem, hSched, hReach⟩
  exact ⟨o, start, T, hPos, hMem,
    rule5c_schedule_relax (fun _ _ h => h) (fun _ _ h => h) (hNoSlower o) hSched, hReach⟩

section Counterexamples6c

/-- One task for the greedy-order counterexample: exclusive device, duration, dependency indices. -/
structure GreedyTask where
  dev : Nat
  dur : Nat
  deps : List Nat
deriving Inhabited

private def readyTime (done : Array (Option Nat)) (devFree : Array Nat) (t : GreedyTask) : Option Nat :=
  t.deps.foldl (fun acc d =>
    match acc, done[d]! with
    | some m, some e => some (max m e)
    | _, _ => none) (some devFree[t.dev]!)

private def pickReady (tasks : Array GreedyTask) (done : Array (Option Nat)) (devFree : Array Nat) :
    Nat → Option (Nat × Nat) → Option (Nat × Nat)
  | 0, best => best
  | k + 1, best =>
      let best' := pickReady tasks done devFree k best
      if done[k]!.isSome then best'
      else match readyTime done devFree tasks[k]! with
        | none => best'
        | some r => match best' with
          | none => some (k, r)
          | some (_, br) => if r < br then some (k, r) else best'

private def greedyRun (tasks : Array GreedyTask) :
    Nat → Array (Option Nat) → Array Nat → Nat
  | 0, done, _ => done.foldl (fun m o => max m (o.getD 0)) 0
  | rem + 1, done, devFree =>
      match pickReady tasks done devFree tasks.size none with
      | none => done.foldl (fun m o => max m (o.getD 0)) 0
      | some (u, r) =>
          let e := r + tasks[u]!.dur
          greedyRun tasks rem (done.setIfInBounds u (some e)) (devFree.setIfInBounds tasks[u]!.dev e)

/-- Greedy simulator: repeatedly starts the earliest-ready task on its exclusive device. -/
def greedyMakespan (tasks : Array GreedyTask) : Nat :=
  greedyRun tasks tasks.size (Array.replicate tasks.size none) (Array.replicate 4 0)

/-- Five-part Graham anomaly: `p` (dur `dp`, dev 0), `q` (2, dev 1), `x` (10, dev B=2, after `p`),
    `y` (1, dev B=2, after `q`), `z` (10, dev A=3, after `y`). -/
def greedyTasks (dp : Nat) : Array GreedyTask :=
  #[⟨0, dp, []⟩, ⟨1, 2, []⟩, ⟨2, 10, [0]⟩, ⟨2, 1, [1]⟩, ⟨3, 10, [3]⟩]

/-- Counterexample 6c(i) (greedy order): speeding up `p` from 3 to 1 (no part slower) raises
    the greedy makespan from 13 to 22, missing a target of 15. -/
theorem rule6c_ce_greedy :
    (∀ i : Fin 5, (greedyTasks 1)[i.val]!.dur ≤ (greedyTasks 3)[i.val]!.dur) ∧
    greedyMakespan (greedyTasks 3) = 13 ∧ greedyMakespan (greedyTasks 1) = 22 ∧
    greedyMakespan (greedyTasks 3) ≤ 15 ∧ ¬ (greedyMakespan (greedyTasks 1) ≤ 15) := by decide

/-- Counterexample 6c(ii) (shared bandwidth): two parallel parts `(10, 10)` finish at `10 ≤ 11`.
    Speeding part 0 to `8` slows neighbour 1 to `12`, so no valid schedule finishes by `11`. -/
theorem rule6c_ce_shared_bw :
    let dOld : Fin 2 → Nat := fun _ => 10
    let dNew : Fin 2 → Nat := fun i => if i.val = 0 then 8 else 12
    let G : ExecGraph 2 := ⟨fun _ _ => False, fun _ _ => False⟩
    (dNew ⟨0, by decide⟩ < dOld ⟨0, by decide⟩ ∧ dOld ⟨1, by decide⟩ < dNew ⟨1, by decide⟩) ∧
    ValidSchedule G dOld (fun _ => 0) 10 ∧ 10 ≤ 11 ∧
    ∀ start T, ValidSchedule G dNew start T → ¬ (T ≤ 11) := by
  refine ⟨by decide, ⟨fun _ => by decide, fun h => False.elim h, fun h => False.elim h⟩, by decide, ?_⟩
  intro start T hS hLe
  have h1 := hS.within ⟨1, by decide⟩
  simp at h1; omega

end Counterexamples6c

/-- `B` is the least natural number satisfying `Suff`. -/
def IsLeast (Suff : Nat → Prop) (B : Nat) : Prop := Suff B ∧ ∀ B', Suff B' → B ≤ B'

private theorem exists_least {Suff : Nat → Prop} {M : Nat} (hM : Suff M) : ∃ B, IsLeast Suff B :=
  Nat.strongRecOn (motive := fun k => Suff k → ∃ B, IsLeast Suff B) M
    (fun k ih hSk => match Classical.em (∃ j < k, Suff j) with
      | Or.inl ⟨j, hj, hSj⟩ => ih j hj hSj
      | Or.inr hNo => ⟨k, hSk, fun B' hSB' =>
          Classical.byContradiction fun h => hNo ⟨B', Nat.lt_of_not_le h, hSB'⟩⟩) hM

/-- Rule 6 (Frontier): if for every capacity `B < m` a relaxation of `withCapacity P bytesAt B`
    stays strictly below `target`, and one feasible version reaches `target` with `M` bytes,
    then the least sufficient memory `B` exists and lies between `m` and `M` (`m ≤ B ≤ M`). -/
theorem rule6_frontier {P : Problem Change Version} {bytesAt : Version → Nat → Nat}
    {S : ChangeSet Change} {target : Rate} {m M : Nat} {Relaxed : Nat → Type}
    (R : ∀ B, B < m → Relaxation (withCapacity P bytesAt B) S (Relaxed B))
    (bnd : Nat → Rate)
    (hBound : ∀ B (hB : B < m), ∀ y, (R B hB).member y → (R B hB).upperSpeed y ≤ bnd B)
    (hBelow : ∀ B, B < m → bnd B < target)
    (hUpper : ∃ x, Feasible (withCapacity P bytesAt M) S x ∧ target ≤ P.speed S x) :
    ∃ B, IsLeast (fun k => ∃ x, Feasible (withCapacity P bytesAt k) S x ∧ target ≤ P.speed S x) B ∧
      m ≤ B ∧ B ≤ M := by
  let Suff : Nat → Prop := fun k => ∃ x, Feasible (withCapacity P bytesAt k) S x ∧ target ≤ P.speed S x
  rcases exists_least (Suff := Suff) hUpper with ⟨B, hLeast⟩
  refine ⟨B, hLeast, ?_, hLeast.2 M hUpper⟩
  exact Classical.byContradiction fun hNot => by
    have hLt : B < m := Nat.lt_of_not_le hNot
    rcases hLeast.1 with ⟨x, hx, hReach⟩
    exact rule5b_excludes_target (R B hLt) (hBound B hLt) (hBelow B hLt) x hx hReach

end Discover
