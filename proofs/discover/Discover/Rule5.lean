/-
  Stage 1 (Rules 5a and 5b): whole-number rates, optional vs mandatory changes,
  feasible-set inclusion (5a), and relaxation bounds (5b).
-/

namespace Discover

/-- Whole-number speed (`tokens` in `timeNs` nanoseconds, `timeNs > 0`),
    compared by cross-multiplication so rounding can never tip a bound. -/
structure Rate where
  tokens : Nat
  timeNs : Nat
  timePos : 0 < timeNs

namespace Rate

/-- `a ≤ b` means `a.tokens / a.timeNs ≤ b.tokens / b.timeNs` without division. -/
def le (a b : Rate) : Prop := a.tokens * b.timeNs ≤ b.tokens * a.timeNs

/-- `a < b` means `a.tokens / a.timeNs < b.tokens / b.timeNs` without division. -/
def lt (a b : Rate) : Prop := a.tokens * b.timeNs < b.tokens * a.timeNs

instance : LE Rate := ⟨Rate.le⟩
instance : LT Rate := ⟨Rate.lt⟩

private theorem mul_rc (x y z : Nat) : x * y * z = x * z * y := by
  rw [Nat.mul_assoc, Nat.mul_comm y z, ← Nat.mul_assoc]

/-- Every rate is at most itself. -/
theorem le_refl (a : Rate) : a ≤ a := Nat.le_refl _

/-- Transitivity of rates: if `a ≤ b` and `b ≤ c`, then `a ≤ c`. -/
theorem le_trans {a b c : Rate} (hab : a ≤ b) (hbc : b ≤ c) : a ≤ c := by
  have h1 := Nat.mul_le_mul_right c.timeNs hab
  have h2 := Nat.mul_le_mul_right a.timeNs hbc
  rw [mul_rc a.tokens b.timeNs c.timeNs, mul_rc b.tokens a.timeNs c.timeNs] at h1
  rw [mul_rc c.tokens b.timeNs a.timeNs] at h2
  exact Nat.le_of_mul_le_mul_right (Nat.le_trans h1 h2) b.timePos

/-- Strict transitivity: if `a ≤ b` and `b < c`, then `a < c`. -/
theorem le_lt_trans {a b c : Rate} (hab : a ≤ b) (hbc : b < c) : a < c := by
  have h1 := Nat.mul_le_mul_right c.timeNs hab
  have h2 := Nat.mul_lt_mul_of_pos_right hbc a.timePos
  rw [mul_rc a.tokens b.timeNs c.timeNs, mul_rc b.tokens a.timeNs c.timeNs] at h1
  rw [mul_rc c.tokens b.timeNs a.timeNs] at h2
  exact Nat.lt_of_mul_lt_mul_right (Nat.lt_of_le_of_lt h1 h2)

/-- A rate strictly below a target cannot reach that target. -/
theorem not_le_of_lt {a b : Rate} (h : a < b) : ¬ (b ≤ a) := Nat.not_le_of_gt h

/-- At most as many tokens in at least as much time cannot give a higher rate. -/
theorem mono {a b : Rate} (htok : a.tokens ≤ b.tokens) (htime : b.timeNs ≤ a.timeNs) : a ≤ b :=
  Nat.le_trans (Nat.mul_le_mul_right b.timeNs htok) (Nat.mul_le_mul_left b.tokens htime)

end Rate

/-- A set of changes, represented as a predicate. -/
abbrev ChangeSet (Change : Type) := Change → Prop

/-- `S` is a subset of `T` when every element of `S` belongs to `T`. -/
def Subset {α : Type} (S T : α → Prop) : Prop := ∀ x, S x → T x

/-- Intersection of two sets (`S ∩ T`). -/
def Inter {α : Type} (S T : α → Prop) : α → Prop := fun x => S x ∧ T x

/-- The empty set (`∅`). -/
def EmptySet {α : Type} : α → Prop := fun _ => False

/-- A search problem from a fixed starting point.
    The constraints and speed of a version may depend on the set `S` of available changes;
    making that dependence explicit is what distinguishes optional changes from mandatory ones. -/
structure Problem (Change Version : Type) where
  uses : Version → Change → Prop
  constraints : ChangeSet Change → Version → Prop
  speed : ChangeSet Change → Version → Rate

/-- `Feasible P S` is `F(S)`: all versions that satisfy the problem's constraints when `S`
    is available and use only changes from `S`. -/
def Feasible (P : Problem Change Version) (S : ChangeSet Change) (x : Version) : Prop :=
  P.constraints S x ∧ Subset (P.uses x) S

/-- Meaning of "optional": adding extra available changes to `S` (forming `T ⊇ S`)
    does not change the constraints or the speed of any version that uses only changes
    from `S` (leaving the extra changes out). -/
structure AllOptional (P : Problem Change Version) : Prop where
  constraints_iff : ∀ {S T : ChangeSet Change} {x : Version},
    Subset S T → Subset (P.uses x) S → (P.constraints S x ↔ P.constraints T x)
  speed_eq : ∀ {S T : ChangeSet Change} {x : Version},
    Subset S T → Subset (P.uses x) S → P.speed S x = P.speed T x

/-- General optionality criterion: if a problem's constraints and speed depend on the
    available set `S` only through the active set `S ∩ uses x`, then all changes are optional. -/
theorem allOptional_of_active {Change Version : Type}
    (uses : Version → Change → Prop)
    (con : ChangeSet Change → Version → Prop)
    (spd : ChangeSet Change → Version → Rate) :
    AllOptional ⟨uses, fun S x => con (Inter S (uses x)) x, fun S x => spd (Inter S (uses x)) x⟩ := by
  have hAct : ∀ {S T : ChangeSet Change} {x : Version},
      Subset S T → Subset (uses x) S → Inter S (uses x) = Inter T (uses x) := by
    intro S T x hST hUses
    funext c
    exact propext ⟨fun ⟨hS, hU⟩ => ⟨hST c hS, hU⟩, fun ⟨_, hU⟩ => ⟨hUses c hU, hU⟩⟩
  refine ⟨fun hST hUses => ?_, fun hST hUses => ?_⟩
  · dsimp only; rw [hAct hST hUses]
  · dsimp only; rw [hAct hST hUses]

/-- Rule 5a (Inclusion): when all changes are optional and `S` is a subset of `T`,
    every feasible version in `F(S)` is also feasible in `F(T)`. -/
theorem rule5a_inclusion (P : Problem Change Version) (hOpt : AllOptional P)
    {S T : ChangeSet Change} (hST : Subset S T) :
    Subset (Feasible P S) (Feasible P T) := by
  intro x ⟨hCon, hUses⟩
  exact ⟨(hOpt.constraints_iff hST hUses).mp hCon, fun c hc => hST c (hUses c hc)⟩

/-- Rule 5a (Speed preservation): when all changes are optional and `S` is a subset of `T`,
    any version in `F(S)` has the exact same speed in the problem for `T`. -/
theorem rule5a_speed (P : Problem Change Version) (hOpt : AllOptional P)
    {S T : ChangeSet Change} (hST : Subset S T) {x : Version} (hx : Feasible P S x) :
    P.speed S x = P.speed T x :=
  hOpt.speed_eq hST hx.2

section MandatoryCounterexample

/-- One candidate change `forced`, mandatory whenever it is in the available set. -/
inductive MandatoryChange | forced

/-- Two versions: `baseline` leaves `forced` out; `withForced` applies it. -/
inductive MandatoryVersion | baseline | withForced

def mandatoryUses : MandatoryVersion → MandatoryChange → Prop
  | .baseline, _ => False
  | .withForced, _ => True

/-- Every change in the available set `S` must be applied (`S ⊆ uses x`). -/
def mandatoryProblem : Problem MandatoryChange MandatoryVersion where
  uses := mandatoryUses
  constraints S x := Subset S (mandatoryUses x)
  speed _ _ := { tokens := 1, timeNs := 1, timePos := Nat.zero_lt_one }

def emptyChanges : ChangeSet MandatoryChange := fun _ => False
def allChanges : ChangeSet MandatoryChange := fun _ => True

/-- Mandatory counterexample (optionality fails): `baseline` leaves `forced` out,
    satisfies the constraints under `∅`, and violates them once `{forced}` is added. -/
theorem mandatory_not_optional : ¬ AllOptional mandatoryProblem := by
  intro hOpt
  have hSub : Subset emptyChanges allChanges := fun _ h => False.elim h
  have hUses : Subset (mandatoryProblem.uses .baseline) emptyChanges := fun _ h => False.elim h
  have hBase : mandatoryProblem.constraints emptyChanges .baseline := fun _ h => False.elim h
  exact ((hOpt.constraints_iff hSub hUses).mp hBase) .forced trivial

/-- Mandatory counterexample (inclusion fails): `∅ ⊆ {forced}` holds, yet
    `F(∅)` is not a subset of `F({forced})` because `baseline ∈ F(∅) \ F({forced})`. -/
theorem mandatory_inclusion_fails :
    Subset emptyChanges allChanges ∧
    ¬ Subset (Feasible mandatoryProblem emptyChanges) (Feasible mandatoryProblem allChanges) := by
  refine ⟨fun _ h => False.elim h, fun hInc => ?_⟩
  have hInEmpty : Feasible mandatoryProblem emptyChanges .baseline :=
    ⟨fun _ h => False.elim h, fun _ h => False.elim h⟩
  exact (hInc .baseline hInEmpty).1 .forced trivial

end MandatoryCounterexample

/-- A relaxation of `F(T)`: a possibly different domain `Relaxed`, a map `embed` sending
    each version to its counterpart, a predicate `member`, and an optimistic speed `upperSpeed`
    that contains every `embed x` (`x ∈ F(T)`) and never underestimates its speed. -/
structure Relaxation (P : Problem Change Version) (T : ChangeSet Change) (Relaxed : Type) where
  embed : Version → Relaxed
  member : Relaxed → Prop
  upperSpeed : Relaxed → Rate
  contains : ∀ {x}, Feasible P T x → member (embed x)
  optimistic : ∀ {x}, Feasible P T x → P.speed T x ≤ upperSpeed (embed x)

/-- Composing relaxations (5c repeatability): relaxing a relaxation yields a relaxation of `F(T)`. -/
def Relaxation.compose {P : Problem Change Version} {T : ChangeSet Change} {R1 R2 : Type}
    (R : Relaxation P T R1) (f : R1 → R2) (member2 : R2 → Prop) (upper2 : R2 → Rate)
    (hMem : ∀ y, R.member y → member2 (f y))
    (hSpd : ∀ y, R.member y → R.upperSpeed y ≤ upper2 (f y)) :
    Relaxation P T R2 where
  embed x := f (R.embed x)
  member := member2
  upperSpeed := upper2
  contains hx := hMem _ (R.contains hx)
  optimistic hx := Rate.le_trans (R.optimistic hx) (hSpd _ (R.contains hx))

/-- Rule 5b (Relaxation bound): if a relaxation's optimistic speed never exceeds `B`,
    then no feasible version in `F(T)` is faster than `B`. -/
theorem rule5b_bound {P : Problem Change Version} {T : ChangeSet Change} {Relaxed : Type}
    (R : Relaxation P T Relaxed) (B : Rate)
    (hBound : ∀ y, R.member y → R.upperSpeed y ≤ B) :
    ∀ x, Feasible P T x → P.speed T x ≤ B := by
  intro x hx
  exact Rate.le_trans (R.optimistic hx) (hBound (R.embed x) (R.contains hx))

/-- Rule 5b (Target exclusion): if a relaxation's bound `B` is strictly below `target`,
    then no feasible version in `F(T)` can reach `target`. -/
theorem rule5b_excludes_target {P : Problem Change Version} {T : ChangeSet Change} {Relaxed : Type}
    (R : Relaxation P T Relaxed) {B target : Rate}
    (hBound : ∀ y, R.member y → R.upperSpeed y ≤ B)
    (hBelow : B < target) :
    ∀ x, Feasible P T x → ¬ (target ≤ P.speed T x) := by
  intro x hx
  exact Rate.not_le_of_lt (Rate.le_lt_trans (rule5b_bound R B hBound x hx) hBelow)

/-- Rules 5a + 5b (Pruning subsets): when all changes are optional and `S ⊆ T`,
    a relaxation bound `B` for `F(T)` also bounds every feasible version in `F(S)`. -/
theorem rule5ab_subset_bound {P : Problem Change Version} (hOpt : AllOptional P)
    {S T : ChangeSet Change} (hST : Subset S T) {Relaxed : Type}
    (R : Relaxation P T Relaxed) (B : Rate)
    (hBound : ∀ y, R.member y → R.upperSpeed y ≤ B) :
    ∀ x, Feasible P S x → P.speed S x ≤ B := by
  intro x hx
  rw [rule5a_speed P hOpt hST hx]
  exact rule5b_bound R B hBound x (rule5a_inclusion P hOpt hST x hx)

/-- Rules 5a + 5b (Target exclusion on subsets): when all changes are optional and `S ⊆ T`,
    if a relaxation of `F(T)` stays strictly below `target`, no version in `F(S)` reaches `target`. -/
theorem rule5ab_subset_excludes_target {P : Problem Change Version} (hOpt : AllOptional P)
    {S T : ChangeSet Change} (hST : Subset S T) {Relaxed : Type}
    (R : Relaxation P T Relaxed) {B target : Rate}
    (hBound : ∀ y, R.member y → R.upperSpeed y ≤ B)
    (hBelow : B < target) :
    ∀ x, Feasible P S x → ¬ (target ≤ P.speed S x) := by
  intro x hx
  exact Rate.not_le_of_lt (Rate.le_lt_trans (rule5ab_subset_bound hOpt hST R B hBound x hx) hBelow)

section NonVersionRelaxationExample

/-- Concrete versions place a whole number of units `k ≤ 1`; speed is `(k + 1) / 1`. -/
def wholeUnitProblem : Problem Unit Nat where
  uses _ _ := False
  constraints _ k := k ≤ 1
  speed _ k := { tokens := k + 1, timeNs := 1, timePos := Nat.zero_lt_one }

/-- Relaxed elements count half-units `r ≤ 3` (up to 1.5 units); whole versions embed as `2 * k`. -/
def halfUnitRelaxation : Relaxation wholeUnitProblem (fun _ => False) Nat where
  embed k := 2 * k
  member r := r ≤ 3
  upperSpeed r := { tokens := r + 2, timeNs := 2, timePos := by decide }
  contains {k} hk := by have h : k ≤ 1 := hk.1; omega
  optimistic {k} _ := by show (k + 1) * 2 ≤ (2 * k + 2) * 1; omega

/-- Example showing `Relaxed` may contain elements that are no counterpart of any concrete
    version: `1` (half a unit) is in `halfUnitRelaxation`, yet no whole-unit version embeds to `1`. -/
theorem relaxed_has_non_version :
    ∃ r, halfUnitRelaxation.member r ∧ ∀ k, halfUnitRelaxation.embed k ≠ r :=
  ⟨1, show 1 ≤ 3 by decide, fun k h => by change 2 * k = 1 at h; omega⟩

end NonVersionRelaxationExample

end Discover
