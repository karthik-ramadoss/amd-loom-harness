/-
  Stage 3: Rule 3 (rate over a whole run of recorded steps), Rule 4 (necessary conditions),
  Rule 5d (search-tree node subtrees, pruning, descendant coverage, missing link from
  Rules 1/2/3 to 5b, and fixed-change counterexample), and Rule 5e (whole search).
-/
import Discover.Rule5
import Discover.Graph

namespace Discover

/-- Sum of `f` over a finite list of steps. -/
def sumMap (f : α → Nat) : List α → Nat
  | [] => 0
  | s :: rest => f s + sumMap f rest

theorem sumMap_mono {f g : α → Nat} :
    ∀ {steps : List α}, (∀ s ∈ steps, f s ≤ g s) → sumMap f steps ≤ sumMap g steps
  | [], _ => Nat.le_refl 0
  | s :: _, h =>
      Nat.add_le_add (h s List.mem_cons_self)
        (sumMap_mono fun t ht => h t (List.mem_cons_of_mem s ht))

/-- Rule 3 (Whole-run rate, cross-multiplied): over any finite list of recorded steps where
    each step `s` yields at most `E s` tokens and takes at least `L s` ns,
    `(∑ tok) * (∑ L) ≤ (∑ E) * (∑ time)`. Never averages per-step rates. -/
theorem rule3_run_mul {α : Type} (steps : List α) (tok time E L : α → Nat)
    (hTok : ∀ s ∈ steps, tok s ≤ E s) (hTime : ∀ s ∈ steps, L s ≤ time s) :
    sumMap tok steps * sumMap L steps ≤ sumMap E steps * sumMap time steps :=
  Nat.le_trans
    (Nat.mul_le_mul_right (sumMap L steps) (sumMap_mono hTok))
    (Nat.mul_le_mul_left (sumMap E steps) (sumMap_mono hTime))

/-- Rule 3 (Whole-run rate as `Rate`): with positive total times, the run's overall
    rate `(∑ tok) / (∑ time)` is at most `(∑ E) / (∑ L)`. -/
theorem rule3_run {α : Type} (steps : List α) (tok time E L : α → Nat)
    (hTok : ∀ s ∈ steps, tok s ≤ E s) (hTime : ∀ s ∈ steps, L s ≤ time s)
    (hTimePos : 0 < sumMap time steps) (hLPos : 0 < sumMap L steps) :
    Rate.mk (sumMap tok steps) (sumMap time steps) hTimePos ≤
    Rate.mk (sumMap E steps) (sumMap L steps) hLPos :=
  rule3_run_mul steps tok time E L hTok hTime

/-- Rule 4 (Necessary condition): if assumptions `As` together rule out `reaches`,
    then every version `x` that reaches the target breaks at least one assumption in `As`. -/
theorem rule4_necessary {Version : Type} {As : List (Version → Prop)} {reaches : Version → Prop}
    (hExcl : ∀ x, (∀ A ∈ As, A x) → ¬ reaches x)
    {x : Version} (hReach : reaches x) :
    ∃ A ∈ As, ¬ A x :=
  Classical.byContradiction fun hNot =>
    hExcl x (fun A hA => Classical.byContradiction fun hNA => hNot ⟨A, hA, hNA⟩) hReach

/-- Rule 4 (Several assumption sets): if every set in `sets` rules out the target,
    then any version that reaches the target breaks at least one assumption in every set. -/
theorem rule4_necessary_sets {Version : Type}
    {sets : List (List (Version → Prop))} {reaches : Version → Prop}
    (hExcl : ∀ As ∈ sets, ∀ x, (∀ A ∈ As, A x) → ¬ reaches x)
    {x : Version} (hReach : reaches x) :
    ∀ As ∈ sets, ∃ A ∈ As, ¬ A x :=
  fun As hAs => rule4_necessary (hExcl As hAs) hReach

/-- Subtree of a search node with `U` fixed as used and `T` = `U` plus open changes
    (everything outside `T` is fixed as unused): all feasible versions in `F(T)` that use `U`. -/
def Subtree (P : Problem Change Version) (U T : ChangeSet Change) (x : Version) : Prop :=
  Feasible P T x ∧ Subset U (P.uses x)

/-- Problem restricted to a node's starting point `U` (changes fixed as used become mandatory). -/
def fixUsed (P : Problem Change Version) (U : ChangeSet Change) : Problem Change Version where
  uses := P.uses
  constraints T x := P.constraints T x ∧ Subset U (P.uses x)
  speed := P.speed

/-- `Feasible (fixUsed P U) T` is exactly `Subtree P U T`. -/
theorem feasible_fixUsed_iff (P : Problem Change Version) (U T : ChangeSet Change) (x : Version) :
    Feasible (fixUsed P U) T x ↔ Subtree P U T x :=
  ⟨fun ⟨⟨hCon, hU⟩, hUses⟩ => ⟨⟨hCon, hUses⟩, hU⟩, fun ⟨⟨hCon, hUses⟩, hU⟩ => ⟨⟨hCon, hU⟩, hUses⟩⟩

/-- Fixing mandatory used changes `U` preserves `AllOptional` for the remaining open changes. -/
theorem fixUsed_allOptional (P : Problem Change Version) (hOpt : AllOptional P)
    (U : ChangeSet Change) : AllOptional (fixUsed P U) where
  constraints_iff hST hUses :=
    ⟨fun ⟨hC, hU⟩ => ⟨(hOpt.constraints_iff hST hUses).mp hC, hU⟩,
     fun ⟨hC, hU⟩ => ⟨(hOpt.constraints_iff hST hUses).mpr hC, hU⟩⟩
  speed_eq hST hUses := hOpt.speed_eq hST hUses

/-- Rule 5d (Child coverage): when all changes are optional, any descendant search node
    `(U', T')` below `(U, T)` (more fixed-used `U ⊆ U'`, fewer allowed `T' ⊆ T`) has its
    subtree inside `Subtree P U T` with the same speed. -/
theorem rule5d_child_subset {P : Problem Change Version} (hOpt : AllOptional P)
    {U U' T T' : ChangeSet Change} (hUU : Subset U U') (hTT : Subset T' T) :
    (∀ x, Subtree P U' T' x → Subtree P U T x) ∧
    (∀ x, Subtree P U' T' x → P.speed T' x = P.speed T x) := by
  refine ⟨fun x ⟨hxT', hxU'⟩ => ⟨rule5a_inclusion P hOpt hTT x hxT', fun c hc => hxU' c (hUU c hc)⟩,
    fun x ⟨hxT', _⟩ => rule5a_speed P hOpt hTT hxT'⟩

/-- Rule 5d (Pruning a search node and every node below it): a relaxation bound `B` for
    node `(U, T)` bounds every version in `Subtree P U T`, and under `AllOptional P` also
    bounds every version in every descendant node `(U', T')` with `U ⊆ U'` and `T' ⊆ T`. -/
theorem rule5d_prune_bound {P : Problem Change Version} (hOpt : AllOptional P)
    {U T : ChangeSet Change} {Relaxed : Type}
    (R : Relaxation (fixUsed P U) T Relaxed) (B : Rate)
    (hBound : ∀ y, R.member y → R.upperSpeed y ≤ B)
    {U' T' : ChangeSet Change} (hUU : Subset U U') (hTT : Subset T' T) :
    ∀ x, Subtree P U' T' x → P.speed T' x ≤ B := by
  intro x hx
  have hSub := rule5d_child_subset hOpt hUU hTT
  rw [hSub.2 x hx]
  exact rule5b_bound R B hBound x ((feasible_fixUsed_iff P U T x).mpr (hSub.1 x hx))

/-- Rule 5d (Target exclusion for a node and its descendants): if the node's relaxation
    bound `B` is strictly below `target`, no version in the subtree or below reaches `target`. -/
theorem rule5d_excludes_target {P : Problem Change Version} (hOpt : AllOptional P)
    {U T : ChangeSet Change} {Relaxed : Type}
    (R : Relaxation (fixUsed P U) T Relaxed) {B target : Rate}
    (hBound : ∀ y, R.member y → R.upperSpeed y ≤ B) (hBelow : B < target)
    {U' T' : ChangeSet Change} (hUU : Subset U U') (hTT : Subset T' T) :
    ∀ x, Subtree P U' T' x → ¬ (target ≤ P.speed T' x) := by
  intro x hx
  exact Rate.not_le_of_lt (Rate.le_lt_trans (rule5d_prune_bound hOpt R B hBound hUU hTT x hx) hBelow)

/-- Missing link (Rule 1 on a search node): if for every active set `A` with `U ⊆ A ⊆ T`,
    `lb u ≤ P.floor A u` and `c` is a chain in `(P.graph A).dep`, then every version in
    `Subtree P.toProblem U T` takes at least `listSum lb c`. -/
theorem subtree_chain_bound {P : GraphProblem n Change} {U T : ChangeSet Change}
    {lb : Fin n → Nat} {c : List (Fin n)}
    (hFloor : ∀ A, Subset U A → Subset A T → ∀ u, lb u ≤ P.floor A u)
    (hChain : ∀ A, Subset U A → Subset A T → IsChain (P.graph A).dep c) :
    ∀ x, Subtree P.toProblem U T x → listSum lb c ≤ x.makespan := by
  intro x ⟨⟨⟨hSched, hFl, _⟩, hUses⟩, hU⟩
  have hUA : Subset U (Inter T x.used) := fun ch hch => ⟨hUses ch (hU ch hch), hU ch hch⟩
  have hAT : Subset (Inter T x.used) T := fun _ h => h.1
  exact rule1_chain hSched
    (fun u => Nat.le_trans (hFloor _ hUA hAT u) (hFl u))
    (hChain _ hUA hAT)

/-- Missing link (Rule 2 serial on a search node): if for every `A` with `U ⊆ A ⊆ T`,
    `lb u ≤ P.floor A u` and distinct nodes in `nodes` are `serial` in `P.graph A`,
    then every version in `Subtree P.toProblem U T` takes at least `listSum lb nodes`. -/
theorem subtree_serial_bound {P : GraphProblem n Change} {U T : ChangeSet Change}
    {lb : Fin n → Nat} {nodes : List (Fin n)} (hNodup : nodes.Nodup)
    (hFloor : ∀ A, Subset U A → Subset A T → ∀ u, lb u ≤ P.floor A u)
    (hSer : ∀ A, Subset U A → Subset A T →
      ∀ u ∈ nodes, ∀ v ∈ nodes, u ≠ v → (P.graph A).serial u v) :
    ∀ x, Subtree P.toProblem U T x → listSum lb nodes ≤ x.makespan := by
  intro x ⟨⟨⟨hSched, hFl, _⟩, hUses⟩, hU⟩
  have hUA : Subset U (Inter T x.used) := fun ch hch => ⟨hUses ch (hU ch hch), hU ch hch⟩
  have hAT : Subset (Inter T x.used) T := fun _ h => h.1
  exact rule2_serial hSched
    (fun u => Nat.le_trans (hFloor _ hUA hAT u) (hFl u))
    hNodup (hSer _ hUA hAT)

/-- Missing link (token cap on a search node): if `P.tokenCap A ≤ E` for every `A` with
    `U ⊆ A ⊆ T`, then every version in `Subtree P.toProblem U T` yields at most `E` tokens. -/
theorem subtree_token_bound {P : GraphProblem n Change} {U T : ChangeSet Change} {E : Nat}
    (hCap : ∀ A, Subset U A → Subset A T → P.tokenCap A ≤ E) :
    ∀ x, Subtree P.toProblem U T x → x.tokens ≤ E := by
  intro x ⟨⟨⟨_, _, hTok⟩, hUses⟩, hU⟩
  have hUA : Subset U (Inter T x.used) := fun ch hch => ⟨hUses ch (hU ch hch), hU ch hch⟩
  have hAT : Subset (Inter T x.used) T := fun _ h => h.1
  exact Nat.le_trans hTok (hCap _ hUA hAT)

/-- Bridge from Rules 1/2/3 to Rule 5b/5d: a makespan lower bound `L > 0` and token cap `E`
    holding over `Subtree P.toProblem U T` form a Stage 1 `Relaxation` bounding speed by `E / L`. -/
def subtree_speed_relaxation (P : GraphProblem n Change) (U T : ChangeSet Change)
    {E L : Nat} (hLPos : 0 < L)
    (hTime : ∀ x, Subtree P.toProblem U T x → L ≤ x.makespan)
    (hTok : ∀ x, Subtree P.toProblem U T x → x.tokens ≤ E) :
    Relaxation (fixUsed P.toProblem U) T Unit where
  embed _ := ()
  member _ := True
  upperSpeed _ := { tokens := E, timeNs := L, timePos := hLPos }
  contains _ := trivial
  optimistic {x} hx :=
    have hs := (feasible_fixUsed_iff P.toProblem U T x).mp hx
    Rate.mono (hTok x hs) (hTime x hs)

section FixedChangeCounterexample

/-- Two optional changes: `fixed` enables `openCh` to reach speed `3/1`, while either
    alone stays at `1/1`. -/
inductive EnablerChange | fixed | openCh

def enablerUses : Bool × Bool → EnablerChange → Prop
  | (e, _), .fixed => e = true
  | (_, o), .openCh => o = true

def enablerProblem : Problem EnablerChange (Bool × Bool) where
  uses := enablerUses
  constraints _ _ := True
  speed _ x :=
    if x.1 && x.2 then { tokens := 3, timeNs := 1, timePos := Nat.zero_lt_one }
    else { tokens := 1, timeNs := 1, timePos := Nat.zero_lt_one }

/-- Counterexample for 5d: even when all changes are optional, a valid bound `1/1` on
    `F({openCh})` (the open changes without `fixed`) says nothing about the search node
    with `U = {fixed}` fixed as used and `T = {fixed, openCh}`, where `(true, true)` reaches `3/1`. -/
theorem fixed_change_breaks_without_bound :
    let rate1 : Rate := { tokens := 1, timeNs := 1, timePos := Nat.zero_lt_one }
    let onlyOpen : ChangeSet EnablerChange := fun c => c = .openCh
    let onlyFixed : ChangeSet EnablerChange := fun c => c = .fixed
    let both : ChangeSet EnablerChange := fun _ => True
    AllOptional enablerProblem ∧
    (∀ x, Feasible enablerProblem onlyOpen x → enablerProblem.speed onlyOpen x ≤ rate1) ∧
    (∃ x, Subtree enablerProblem onlyFixed both x ∧ rate1 < enablerProblem.speed both x) := by
  refine ⟨⟨fun _ _ => Iff.rfl, fun _ _ => rfl⟩, ?_, ?_⟩
  · rintro ⟨e, o⟩ ⟨_, hUses⟩
    cases e with
    | false => exact Nat.le_refl 1
    | true =>
        have h : EnablerChange.fixed = .openCh := hUses .fixed rfl
        cases h
  · refine ⟨(true, true), ⟨⟨trivial, fun _ _ => trivial⟩, ?_⟩, show 1 * 1 < 3 * 1 by decide⟩
    intro c hc; cases hc; rfl

end FixedChangeCounterexample

/-- A search leaf covering `Subtree P used avail`. -/
structure SearchLeaf (Change : Type) where
  used : ChangeSet Change
  avail : ChangeSet Change

/-- Rule 5e (Whole search over a covering leaf list): if `leaves` covers `F(T)` and every leaf
    has a bound ruling out `target`, then no version in `F(T)` reaches `target`. -/
theorem rule5e_whole_search {P : Problem Change Version} (hOpt : AllOptional P)
    {T : ChangeSet Change} {leaves : List (SearchLeaf Change)} {target : Rate}
    (hCover : ∀ x, Feasible P T x → ∃ l ∈ leaves, Subtree P l.used l.avail x)
    (hSub : ∀ l ∈ leaves, Subset l.avail T)
    (hMiss : ∀ l ∈ leaves, ∀ x, Subtree P l.used l.avail x → ¬ (target ≤ P.speed l.avail x)) :
    ∀ x, Feasible P T x → ¬ (target ≤ P.speed T x) := by
  intro x hx
  rcases hCover x hx with ⟨l, hl, hxl⟩
  rw [← rule5a_speed P hOpt (hSub l hl) hxl.1]
  exact hMiss l hl x hxl

/-- Rule 5e (Early stop): if closed leaves miss `target` and every remaining version in `F(T)`
    lies in an open leaf whose bound is at most `B` (e.g. the largest bound among open nodes),
    then every version in `F(T)` either misses `target` or has speed at most `B`. -/
theorem rule5e_early_stop {P : Problem Change Version} (hOpt : AllOptional P)
    {T : ChangeSet Change} {closed openLeaves : List (SearchLeaf Change)}
    {bound : SearchLeaf Change → Rate} {target B : Rate}
    (hCover : ∀ x, Feasible P T x →
      (∃ l ∈ closed, Subtree P l.used l.avail x) ∨
      (∃ l ∈ openLeaves, Subtree P l.used l.avail x))
    (hClosedSub : ∀ l ∈ closed, Subset l.avail T)
    (hOpenSub : ∀ l ∈ openLeaves, Subset l.avail T)
    (hClosedMiss : ∀ l ∈ closed, ∀ x, Subtree P l.used l.avail x → ¬ (target ≤ P.speed l.avail x))
    (hOpenBound : ∀ l ∈ openLeaves, ∀ x, Subtree P l.used l.avail x → P.speed l.avail x ≤ bound l)
    (hMax : ∀ l ∈ openLeaves, bound l ≤ B) :
    ∀ x, Feasible P T x → ¬ (target ≤ P.speed T x) ∨ P.speed T x ≤ B := by
  intro x hx
  rcases hCover x hx with ⟨l, hl, hxl⟩ | ⟨l, hl, hxl⟩
  · left
    rw [← rule5a_speed P hOpt (hClosedSub l hl) hxl.1]
    exact hClosedMiss l hl x hxl
  · right
    rw [← rule5a_speed P hOpt (hOpenSub l hl) hxl.1]
    exact Rate.le_trans (hOpenBound l hl x hxl) (hMax l hl)

/-- Add or remove one change from a set (`S ∪ {c}`, `S \ {c}`). -/
def Insert {Change : Type} (c : Change) (S : ChangeSet Change) : ChangeSet Change := fun d => d = c ∨ S d
def Remove {Change : Type} (c : Change) (S : ChangeSet Change) : ChangeSet Change := fun d => S d ∧ d ≠ c

/-- Inductive search tree: a leaf, or a branch on `c` into "used" (`U ∪ {c}`, `T`)
    and "not used" (`U`, `T \ {c}`). -/
inductive SearchTree (Change : Type) where
  | leaf
  | branch (c : Change) (used unused : SearchTree Change)

/-- Leaves produced by a search tree starting from `(U, T)`. -/
def SearchTree.leaves {Change : Type} (U T : ChangeSet Change) : SearchTree Change → List (SearchLeaf Change)
  | .leaf => [⟨U, T⟩]
  | .branch c lUsed lUnused => lUsed.leaves (Insert c U) T ++ lUnused.leaves U (Remove c T)

/-- Every leaf under `(U, T)` has `avail ⊆ T`. -/
theorem SearchTree.leaves_avail_sub {Change : Type} :
    ∀ (t : SearchTree Change) (U T : ChangeSet Change) {l : SearchLeaf Change},
      l ∈ t.leaves U T → Subset l.avail T
  | .leaf, _, _, _, h => by simp [SearchTree.leaves] at h; subst h; exact fun _ x => x
  | .branch c lU lN, U, T, _, h => by
      rcases List.mem_append.mp h with h1 | h2
      · exact lU.leaves_avail_sub (Insert c U) T h1
      · exact fun d hd => (lN.leaves_avail_sub U (Remove c T) h2 d hd).1

/-- Rule 5e (Tree coverage): with all changes optional, every version in `Subtree P U T`
    lies in the subtree of some leaf of any search tree rooted at `(U, T)`. -/
theorem SearchTree.leaves_cover {P : Problem Change Version} (hOpt : AllOptional P) :
    ∀ (t : SearchTree Change) (U T : ChangeSet Change) {x : Version},
      Subtree P U T x → ∃ l ∈ t.leaves U T, Subtree P l.used l.avail x
  | .leaf, U, T, _, hx => ⟨⟨U, T⟩, List.mem_cons_self, hx⟩
  | .branch c lU lN, U, T, x, ⟨⟨hCon, hUses⟩, hU⟩ => by
      rcases Classical.em (P.uses x c) with hC | hNC
      · rcases lU.leaves_cover hOpt (Insert c U) T
          ⟨⟨hCon, hUses⟩, fun d hd => hd.elim (fun e => e ▸ hC) (hU d)⟩ with ⟨l, hl, hxl⟩
        exact ⟨l, List.mem_append_left _ hl, hxl⟩
      · have hUR : Subset (P.uses x) (Remove c T) := fun d hd => ⟨hUses d hd, fun e => hNC (e ▸ hd)⟩
        have hCR := (hOpt.constraints_iff (fun _ h => h.1) hUR).mpr hCon
        rcases lN.leaves_cover hOpt U (Remove c T) ⟨⟨hCR, hUR⟩, hU⟩ with ⟨l, hl, hxl⟩
        exact ⟨l, List.mem_append_right _ hl, hxl⟩

/-- Rule 5e (Whole search from a tree): when all changes are optional and every leaf of a tree
    rooted at `(∅, T)` has a bound below `target`, no version in `F(T)` reaches `target`. -/
theorem rule5e_tree_whole_search {P : Problem Change Version} (hOpt : AllOptional P)
    {T : ChangeSet Change} (t : SearchTree Change)
    {bound : SearchLeaf Change → Rate} {target : Rate}
    (hLeaf : ∀ l ∈ t.leaves EmptySet T,
      bound l < target ∧ ∀ x, Subtree P l.used l.avail x → P.speed l.avail x ≤ bound l) :
    ∀ x, Feasible P T x → ¬ (target ≤ P.speed T x) :=
  rule5e_whole_search hOpt
    (fun _ hx => t.leaves_cover hOpt EmptySet T ⟨hx, fun _ h => False.elim h⟩)
    (fun _ hl => t.leaves_avail_sub EmptySet T hl)
    (fun l hl x hxl => Rate.not_le_of_lt (Rate.le_lt_trans ((hLeaf l hl).2 x hxl) (hLeaf l hl).1))

/-- Sum of `f` over `0, ..., m - 1`, positive whenever `m > 0` and every term is positive. -/
def sumFin {m : Nat} (f : Fin m → Nat) : Nat := sumMap f (List.finRange m)

private theorem sumMap_pos_of_mem {α : Type} {f : α → Nat} :
    ∀ {xs : List α} {a : α}, a ∈ xs → 0 < f a → 0 < sumMap f xs
  | _ :: _, _, hMem, hPos => by
      rcases List.mem_cons.mp hMem with rfl | hR
      · simp [sumMap]; omega
      · have ih := sumMap_pos_of_mem hR hPos; simp [sumMap]; omega

theorem sumFin_pos {m : Nat} {f : Fin m → Nat} (hm : 0 < m) (hPos : ∀ i, 0 < f i) : 0 < sumFin f :=
  sumMap_pos_of_mem (List.mem_finRange ⟨0, hm⟩) (hPos ⟨0, hm⟩)

/-- One complete version over `m` recorded steps: one shared set of changes `used`,
    with its own durations, schedule, positive makespan, and accepted tokens per step. -/
structure RunVersion (n m : Nat) (Change : Type) where
  used : Change → Prop
  dur : Fin m → Fin n → Nat
  start : Fin m → Fin n → Nat
  makespan : Fin m → Nat
  makespanPos : ∀ i, 0 < makespan i
  tokens : Fin m → Nat

def RunVersion.atStep (x : RunVersion n m Change) (i : Fin m) : GraphVersion n Change :=
  ⟨x.used, x.dur i, x.start i, x.makespan i, x.makespanPos i, x.tokens i⟩

/-- A whole run of `m > 0` recorded steps as one problem (same graph per active set,
    per-step floors and token caps). -/
structure RunProblem (n m : Nat) (Change : Type) where
  graph : ChangeSet Change → ExecGraph n
  floor : Fin m → ChangeSet Change → Fin n → Nat
  tokenCap : Fin m → ChangeSet Change → Nat
  stepsPos : 0 < m

def RunProblem.stepProblem (P : RunProblem n m Change) (i : Fin m) : GraphProblem n Change :=
  ⟨P.graph, P.floor i, P.tokenCap i⟩

/-- View a `RunProblem` as a Stage 1 `Problem` with speed `(∑ tokens) / (∑ makespan)`. -/
def RunProblem.toProblem (P : RunProblem n m Change) : Problem Change (RunVersion n m Change) where
  uses x := x.used
  constraints S x := ∀ i : Fin m, (P.stepProblem i).toProblem.constraints S (x.atStep i)
  speed _ x := ⟨sumFin x.tokens, sumFin x.makespan, sumFin_pos P.stepsPos x.makespanPos⟩

/-- Every `RunProblem` satisfies `AllOptional` directly via `allOptional_of_active`. -/
theorem runProblem_allOptional (P : RunProblem n m Change) : AllOptional P.toProblem :=
  allOptional_of_active (fun (x : RunVersion n m Change) => x.used)
    (fun A x => ∀ i : Fin m,
      ValidSchedule (P.graph A) (x.dur i) (x.start i) (x.makespan i) ∧
      (∀ u, P.floor i A u ≤ x.dur i u) ∧ x.tokens i ≤ P.tokenCap i A)
    (fun _ x => ⟨sumFin x.tokens, sumFin x.makespan, sumFin_pos P.stepsPos x.makespanPos⟩)

/-- Whole-run chain bound on `(U, T)`: per-step `subtree_chain_bound` and `subtree_token_bound`
    combine via Rule 3 (`rule3_run`) into an overall rate bound `(∑ E) / (∑ chain_lb)`. -/
theorem run_subtree_chain_bound {P : RunProblem n m Change} {U T : ChangeSet Change}
    {lb : Fin m → Fin n → Nat} {c : Fin m → List (Fin n)} {E : Fin m → Nat}
    (hFloor : ∀ i A, Subset U A → Subset A T → ∀ u, lb i u ≤ P.floor i A u)
    (hChain : ∀ i A, Subset U A → Subset A T → IsChain (P.graph A).dep (c i))
    (hCap : ∀ i A, Subset U A → Subset A T → P.tokenCap i A ≤ E i)
    (hLPos : 0 < sumFin (fun i => listSum (lb i) (c i))) :
    ∀ x, Subtree P.toProblem U T x →
      P.toProblem.speed T x ≤ Rate.mk (sumFin E) (sumFin (fun i => listSum (lb i) (c i))) hLPos := by
  intro x ⟨⟨hCon, hUses⟩, hU⟩
  have hStep : ∀ i : Fin m, Subtree (P.stepProblem i).toProblem U T (x.atStep i) := fun i => ⟨⟨hCon i, hUses⟩, hU⟩
  exact rule3_run (List.finRange m) x.tokens x.makespan E (fun i => listSum (lb i) (c i))
    (fun i _ => subtree_token_bound (hCap i) (x.atStep i) (hStep i))
    (fun i _ => subtree_chain_bound (hFloor i) (hChain i) (x.atStep i) (hStep i))
    (sumFin_pos P.stepsPos x.makespanPos) hLPos

/-- Package a whole-run chain bound as a Stage 1 `Relaxation` of `(U, T)`. -/
def run_subtree_relaxation (P : RunProblem n m Change) (U T : ChangeSet Change)
    {lb : Fin m → Fin n → Nat} {c : Fin m → List (Fin n)} {E : Fin m → Nat}
    (hFloor : ∀ i A, Subset U A → Subset A T → ∀ u, lb i u ≤ P.floor i A u)
    (hChain : ∀ i A, Subset U A → Subset A T → IsChain (P.graph A).dep (c i))
    (hCap : ∀ i A, Subset U A → Subset A T → P.tokenCap i A ≤ E i)
    (hLPos : 0 < sumFin (fun i => listSum (lb i) (c i))) :
    Relaxation (fixUsed P.toProblem U) T Unit :=
  ⟨fun _ => (), fun _ => True, fun _ => ⟨sumFin E, sumFin (fun i => listSum (lb i) (c i)), hLPos⟩,
   fun _ => trivial, fun hx =>
     run_subtree_chain_bound hFloor hChain hCap hLPos _ ((feasible_fixUsed_iff P.toProblem U T _).mp hx)⟩

end Discover
