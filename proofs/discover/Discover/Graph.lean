/-
  Stage 2: finite execution graph, valid schedules (with selective serialization so
  side-by-side `hidden` launches on a device are supported), Rule 1 (chain bound),
  Rule 2 (exclusive-device sum and rate limit), Rule 5c (relaxation builders), and
  proof that a graph optimization problem satisfies `AllOptional` from Stage 1.
-/
import Discover.Rule5

namespace Discover

/-- Finite execution graph on `n` nodes: mandatory dependencies `dep`, and pairs
    `serial` that cannot overlap in time (chosen per pair or per non-hidden nodes on
    an exclusive device, so side-by-side launches on a GPU remain allowed). -/
structure ExecGraph (n : Nat) where
  dep : Fin n → Fin n → Prop
  serial : Fin n → Fin n → Prop

/-- Selective serialization from device assignment: two distinct nodes cannot overlap
    when they share an exclusive device and neither is marked `hidden` (side-by-side). -/
def deviceSerial {Dev : Type} (dev : Fin n → Dev) (exclusive : Dev → Prop)
    (hidden : Fin n → Prop) (u v : Fin n) : Prop :=
  u ≠ v ∧ dev u = dev v ∧ exclusive (dev u) ∧ ¬ hidden u ∧ ¬ hidden v

/-- A schedule `start` finishing by `makespan` is valid for `(G, dur)` if every node
    finishes by `makespan`, respects every `dep` edge, and never overlaps any `serial` pair. -/
structure ValidSchedule (G : ExecGraph n) (dur : Fin n → Nat)
    (start : Fin n → Nat) (makespan : Nat) : Prop where
  within : ∀ u, start u + dur u ≤ makespan
  respects_dep : ∀ {u v}, G.dep u v → start u + dur u ≤ start v
  respects_serial : ∀ {u v}, G.serial u v →
    start u + dur u ≤ start v ∨ start v + dur v ≤ start u

/-- Consecutive nodes in a chain are linked by `dep`. -/
def IsChain (dep : Fin n → Fin n → Prop) : List (Fin n) → Prop
  | [] => True
  | [_] => True
  | u :: v :: rest => dep u v ∧ IsChain dep (v :: rest)

/-- Sum of `f` over a list of nodes. -/
def listSum (f : Fin n → Nat) : List (Fin n) → Nat
  | [] => 0
  | u :: rest => f u + listSum f rest

private theorem listSum_mono {f g : Fin n → Nat} (h : ∀ u, f u ≤ g u) :
    ∀ xs, listSum f xs ≤ listSum g xs
  | [] => Nat.le_refl 0
  | u :: rest => Nat.add_le_add (h u) (listSum_mono h rest)

private theorem chain_bound_aux {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v) :
    ∀ (u : Fin n) (rest : List (Fin n)),
      IsChain G.dep (u :: rest) → start u + listSum lb (u :: rest) ≤ T
  | u, [], _ => by
      simp [listSum]
      exact Nat.le_trans (Nat.add_le_add_left (hLb u) (start u)) (hSched.within u)
  | u, v :: rest, ⟨hDep, hRest⟩ => by
      have ih := chain_bound_aux hSched hLb v rest hRest
      have h1 : start u + lb u ≤ start v :=
        Nat.le_trans (Nat.add_le_add_left (hLb u) (start u)) (hSched.respects_dep hDep)
      have h2 := Nat.add_le_add_right h1 (listSum lb (v :: rest))
      rw [Nat.add_assoc] at h2
      exact Nat.le_trans h2 ih

/-- Rule 1 (Chain): if nothing starts before its dependencies finish and every node takes
    at least its lower bound `lb`, the step takes at least the sum of `lb` along any chain. -/
theorem rule1_chain {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    {c : List (Fin n)} (hChain : IsChain G.dep c) :
    listSum lb c ≤ T := by
  cases c with
  | nil => exact Nat.zero_le T
  | cons u rest =>
      exact Nat.le_trans (Nat.le_add_left _ (start u)) (chain_bound_aux hSched hLb u rest hChain)

/-- Every pair of distinct positions in `xs` runs without overlapping in time. -/
def PairwiseDisjoint (dur start : Fin n → Nat) : List (Fin n) → Prop
  | [] => True
  | u :: rest =>
    (∀ v ∈ rest, start u + dur u ≤ start v ∨ start v + dur v ≤ start u) ∧
    PairwiseDisjoint dur start rest

private def splitMin (key : α → Nat) : α → List α → α × List α
  | u, [] => (u, [])
  | u, v :: rest =>
    let (m, rem) := splitMin key v rest
    if key u ≤ key m then (u, v :: rest) else (m, u :: rem)

private theorem splitMin_spec (key lb dur start : Fin n → Nat) :
    ∀ (u : Fin n) (rest : List (Fin n)),
      let r := splitMin key u rest
      r.2.length = rest.length ∧
      listSum lb (u :: rest) = lb r.1 + listSum lb r.2 ∧
      (∀ x ∈ u :: rest, key r.1 ≤ key x) ∧
      (r.1 ∈ u :: rest ∧ ∀ x ∈ r.2, x ∈ u :: rest) ∧
      (PairwiseDisjoint dur start (u :: rest) →
        (∀ v ∈ r.2, start r.1 + dur r.1 ≤ start v ∨ start v + dur v ≤ start r.1) ∧
        PairwiseDisjoint dur start r.2)
  | u, [] => by
      dsimp only [splitMin]
      refine ⟨rfl, rfl, ?_, ⟨by simp, fun _ h => by simp at h⟩, fun _ => ⟨fun _ h => by simp at h, trivial⟩⟩
      intro x hx; simp at hx; subst hx; exact Nat.le_refl _
  | u, v :: rest => by
      have ih := splitMin_spec key lb dur start v rest
      dsimp only [splitMin]
      generalize hR : splitMin key v rest = r at ih ⊢
      rcases ih with ⟨hLen, hSum, hMin, ⟨hMIn, hRemIn⟩, hPD⟩
      split
      next hle =>
        refine ⟨rfl, rfl, ?_, ⟨by simp, fun x hx => List.mem_cons_of_mem u hx⟩, fun h => h⟩
        intro x hx
        rcases List.mem_cons.mp hx with rfl | hx'
        · exact Nat.le_refl _
        · exact Nat.le_trans hle (hMin x hx')
      next hle =>
        have hlt : key r.1 ≤ key u := Nat.le_of_not_le hle
        refine ⟨by simp [hLen], ?_, ?_, ⟨List.mem_cons_of_mem u hMIn, ?_⟩, ?_⟩
        · change lb u + listSum lb (v :: rest) = lb r.1 + (lb u + listSum lb r.2)
          rw [hSum]; omega
        · intro x hx
          rcases List.mem_cons.mp hx with rfl | hx'
          · exact hlt
          · exact hMin x hx'
        · intro x hx
          rcases List.mem_cons.mp hx with rfl | hx'
          · exact List.mem_cons_self
          · exact List.mem_cons_of_mem u (hRemIn x hx')
        · rintro ⟨hU, hVR⟩
          rcases hPD hVR with ⟨hMD, hRemD⟩
          refine ⟨?_, ⟨fun w hw => hU w (hRemIn w hw), hRemD⟩⟩
          intro w hw
          rcases List.mem_cons.mp hw with rfl | hw'
          · exact (hU r.1 hMIn).symm
          · exact hMD w hw'

private theorem serial_bound_aux {dur lb start : Fin n → Nat} {T : Nat}
    (hLb : ∀ v, lb v ≤ dur v) :
    ∀ (k : Nat) (xs : List (Fin n)) (t0 : Nat),
      xs.length = k →
      PairwiseDisjoint dur start xs →
      (∀ v ∈ xs, t0 ≤ start v) →
      (∀ v ∈ xs, start v + dur v ≤ T) →
      t0 ≤ T →
      t0 + listSum lb xs ≤ T
  | 0, [], t0, _, _, _, _, ht0 => by simpa [listSum] using ht0
  | k + 1, u :: rest, t0, hLen, hPD, hStart, hWithin, ht0 => by
      have hRestLen : rest.length = k := by simpa using hLen
      have hSpec := splitMin_spec (fun v => start v + dur v) lb dur start u rest
      generalize hR : splitMin (fun v => start v + dur v) u rest = r at hSpec
      rcases hSpec with ⟨hrLen, hrSum, hrMin, ⟨hrMIn, hrRemIn⟩, hrPD⟩
      rcases hrPD hPD with ⟨hMDisj, hRemPD⟩
      rw [hrSum]
      rcases Nat.eq_zero_or_pos (dur r.1) with hZero | hPos
      · have hLb0 : lb r.1 = 0 := by have := hLb r.1; omega
        have ih := serial_bound_aux hLb k r.2 t0 (hrLen.trans hRestLen) hRemPD
          (fun v hv => hStart v (hrRemIn v hv)) (fun v hv => hWithin v (hrRemIn v hv)) ht0
        omega
      · let t1 := start r.1 + dur r.1
        have ht1T : t1 ≤ T := hWithin r.1 hrMIn
        have hStart1 : ∀ v ∈ r.2, t1 ≤ start v := by
          intro v hv
          rcases hMDisj v hv with h1 | h2
          · exact h1
          · have hMinV := hrMin v (hrRemIn v hv)
            omega
        have ih := serial_bound_aux hLb k r.2 t1 (hrLen.trans hRestLen) hRemPD
          hStart1 (fun v hv => hWithin v (hrRemIn v hv)) ht1T
        have hStep : t0 + lb r.1 ≤ t1 := by
          have := hStart r.1 hrMIn
          have := hLb r.1
          omega
        omega

private theorem pairwiseDisjoint_of_serial {G : ExecGraph n} {dur start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) :
    ∀ (xs : List (Fin n)), xs.Nodup →
      (∀ u ∈ xs, ∀ v ∈ xs, u ≠ v → G.serial u v) →
      PairwiseDisjoint dur start xs
  | [], _, _ => trivial
  | u :: rest, hNd, hSer => by
      rcases List.nodup_cons.mp hNd with ⟨hNotIn, hNdRest⟩
      refine ⟨fun v hv => ?_, pairwiseDisjoint_of_serial hSched rest hNdRest ?_⟩
      · have hNe : u ≠ v := fun hEq => hNotIn (hEq ▸ hv)
        exact hSched.respects_serial (hSer u List.mem_cons_self v (List.mem_cons_of_mem u hv) hNe)
      · intro a ha b hb hNe
        exact hSer a (List.mem_cons_of_mem u ha) b (List.mem_cons_of_mem u hb) hNe

/-- Rule 2 (Exclusive / serialized work): any duplicate-free list of mutually serialized
    nodes takes at least the sum of their lower bounds. -/
theorem rule2_serial {G : ExecGraph n} {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    {nodes : List (Fin n)} (hNodup : nodes.Nodup)
    (hSer : ∀ u ∈ nodes, ∀ v ∈ nodes, u ≠ v → G.serial u v) :
    listSum lb nodes ≤ T := by
  have hPD := pairwiseDisjoint_of_serial hSched nodes hNodup hSer
  have h := serial_bound_aux hLb nodes.length nodes 0 rfl hPD
    (fun _ _ => Nat.zero_le _) (fun v _ => hSched.within v) (Nat.zero_le T)
  simpa using h

/-- Rule 2 (Exclusive device with `hidden` launches excluded): distinct non-hidden nodes
    on one exclusive device take at least the sum of their lower bounds. -/
theorem rule2_exclusive_device {Dev : Type} {dev : Fin n → Dev} {exclusive : Dev → Prop}
    {hidden : Fin n → Prop} {G : ExecGraph n}
    (hDevSer : ∀ u v, deviceSerial dev exclusive hidden u v → G.serial u v)
    {dur lb start : Fin n → Nat} {T : Nat}
    (hSched : ValidSchedule G dur start T) (hLb : ∀ v, lb v ≤ dur v)
    (d : Dev) (hExcl : exclusive d) {nodes : List (Fin n)} (hNodup : nodes.Nodup)
    (hOn : ∀ u ∈ nodes, dev u = d ∧ ¬ hidden u) :
    listSum lb nodes ≤ T :=
  rule2_serial hSched hLb hNodup fun u hu v hv hNe =>
    hDevSer u v ⟨hNe, (hOn u hu).1.trans (hOn v hv).1.symm, (hOn u hu).1 ▸ hExcl, (hOn u hu).2, (hOn v hv).2⟩

/-- Rule 2 (Rate limit, exact cross-multiplication): a device handling at most `R` units
    per `unitNs` nanoseconds needs `W * unitNs ≤ R * timeNs` for at least `W` units of work. -/
theorem rule2_rate {W actual R unitNs timeNs : Nat}
    (hWork : W ≤ actual) (hCap : actual * unitNs ≤ R * timeNs) :
    W * unitNs ≤ R * timeNs :=
  Nat.le_trans (Nat.mul_le_mul_right unitNs hWork) hCap

/-- Rule 2 (Rate limit, whole-nanosecond ceiling): when `R > 0`, `W * unitNs ≤ R * timeNs`
    gives the whole-nanosecond lower bound `(W * unitNs + R - 1) / R ≤ timeNs`. -/
theorem rule2_rate_ceil {W R unitNs timeNs : Nat}
    (hR : 0 < R) (hBound : W * unitNs ≤ R * timeNs) :
    (W * unitNs + R - 1) / R ≤ timeNs := by
  have hLt : W * unitNs + R - 1 < R * (timeNs + 1) := by
    rw [Nat.mul_add, Nat.mul_one]; omega
  exact Nat.le_of_lt_succ (Nat.div_lt_of_lt_mul hLt)

/-- Rule 2 (Aggregate rate limit over a list of operations): if each node does at least
    `w u` units and total work satisfies the bandwidth limit, `listSum w xs * unitNs ≤ R * T`. -/
theorem rule2_rate_sum {w actual : Fin n → Nat} {R unitNs T : Nat} {xs : List (Fin n)}
    (hWork : ∀ u, w u ≤ actual u) (hCap : listSum actual xs * unitNs ≤ R * T) :
    listSum w xs * unitNs ≤ R * T :=
  rule2_rate (listSum_mono hWork xs) hCap

/-- Rule 5c (Graph schedule relaxation): dropping dependency edges, dropping serial pairs,
    or lowering durations keeps every valid schedule valid for the same makespan `T`. -/
theorem rule5c_schedule_relax {G G' : ExecGraph n} {dur dur' start : Fin n → Nat} {T : Nat}
    (hDep : ∀ u v, G'.dep u v → G.dep u v)
    (hSer : ∀ u v, G'.serial u v → G.serial u v)
    (hDur : ∀ u, dur' u ≤ dur u)
    (hSched : ValidSchedule G dur start T) :
    ValidSchedule G' dur' start T where
  within u := Nat.le_trans (Nat.add_le_add_left (hDur u) (start u)) (hSched.within u)
  respects_dep h :=
    Nat.le_trans (Nat.add_le_add_left (hDur _) (start _)) (hSched.respects_dep (hDep _ _ h))
  respects_serial h :=
    match hSched.respects_serial (hSer _ _ h) with
    | Or.inl h1 => Or.inl (Nat.le_trans (Nat.add_le_add_left (hDur _) (start _)) h1)
    | Or.inr h2 => Or.inr (Nat.le_trans (Nat.add_le_add_left (hDur _) (start _)) h2)

/-- Rule 5c (Leave out a constraint): any weaker predicate containing `F(T)` gives a relaxation. -/
def rule5c_drop_constraint (P : Problem Change Version) (T : ChangeSet Change)
    (relaxedMember : Version → Prop) (hWeaker : ∀ {x}, Feasible P T x → relaxedMember x) :
    Relaxation P T Version where
  embed := id
  member := relaxedMember
  upperSpeed := P.speed T
  contains hx := hWeaker hx
  optimistic _ := Rate.le_refl _

/-- Rule 5c (Lower time / upper tokens): replacing each version's time by a lower bound
    and its accepted tokens by an upper bound gives a relaxation. -/
def rule5c_raise_bound (P : Problem Change Version) (T : ChangeSet Change)
    (upperRate : Version → Rate)
    (hTok : ∀ {x}, Feasible P T x → (P.speed T x).tokens ≤ (upperRate x).tokens)
    (hTime : ∀ {x}, Feasible P T x → (upperRate x).timeNs ≤ (P.speed T x).timeNs) :
    Relaxation P T Version where
  embed := id
  member := Feasible P T
  upperSpeed := upperRate
  contains hx := hx
  optimistic hx := Rate.mono (hTok hx) (hTime hx)

/-- One complete version of a graph optimization problem: which changes it uses,
    its per-node durations, schedule, makespan, and accepted tokens. -/
structure GraphVersion (n : Nat) (Change : Type) where
  used : Change → Prop
  dur : Fin n → Nat
  start : Fin n → Nat
  makespan : Nat
  makespanPos : 0 < makespan
  tokens : Nat

/-- A graph optimization problem from a fixed baseline: optional changes may drop
    selected `dep` edges or `serial` pairs, lower selected node durations down to `floor`,
    or change accepted tokens. Unused changes leave the baseline graph and times unchanged. -/
structure GraphProblem (n : Nat) (Change : Type) where
  baseGraph : ExecGraph n
  baseDur : Fin n → Nat
  floor : Fin n → Nat
  baseTokens : Nat
  allowsDropDep : Change → Fin n → Fin n → Prop
  allowsDropSerial : Change → Fin n → Fin n → Prop
  changesNode : Change → Fin n → Prop
  changesTokens : Change → Prop

/-- A change is active for `(S, x)` when it is both available in `S` and used by `x`. -/
def activeChange (S : ChangeSet Change) (x : GraphVersion n Change) (c : Change) : Prop :=
  S c ∧ x.used c

/-- Effective execution graph under available set `S` and version `x`: baseline edges and
    serial pairs remain in force unless dropped by an active change in `S ∩ x.used`. -/
def GraphProblem.effectiveGraph (P : GraphProblem n Change)
    (S : ChangeSet Change) (x : GraphVersion n Change) : ExecGraph n where
  dep u v := P.baseGraph.dep u v ∧ ∀ c, activeChange S x c → ¬ P.allowsDropDep c u v
  serial u v := P.baseGraph.serial u v ∧ ∀ c, activeChange S x c → ¬ P.allowsDropSerial c u v

/-- Turn a `GraphProblem` into a Stage 1 `Problem`: constraints check the effective graph's
    schedule, floors, and that nodes/tokens untouched by active changes keep baseline values. -/
def GraphProblem.toProblem (P : GraphProblem n Change) :
    Problem Change (GraphVersion n Change) where
  uses x := x.used
  constraints S x :=
    ValidSchedule (P.effectiveGraph S x) x.dur x.start x.makespan ∧
    (∀ u, P.floor u ≤ x.dur u) ∧
    (∀ u, (∀ c, activeChange S x c → ¬ P.changesNode c u) → x.dur u = P.baseDur u) ∧
    ((∀ c, activeChange S x c → ¬ P.changesTokens c) → x.tokens = P.baseTokens)
  speed _ x := { tokens := x.tokens, timeNs := x.makespan, timePos := x.makespanPos }

/-- Connection to Stage 1: every `GraphProblem` has the `AllOptional` property because
    adding available changes that `x` leaves out leaves `activeChange`, the effective graph
    (edges and serial pairs), the allowed durations, tokens, and speed identical. -/
theorem graphProblem_allOptional (P : GraphProblem n Change) :
    AllOptional P.toProblem := by
  have hAct : ∀ {S T : ChangeSet Change} {x : GraphVersion n Change},
      Subset S T → Subset x.used S → ∀ c, activeChange S x c ↔ activeChange T x c := by
    intro S T x hST hUses c
    exact ⟨fun ⟨hS, hU⟩ => ⟨hST c hS, hU⟩, fun ⟨_, hU⟩ => ⟨hUses c hU, hU⟩⟩
  refine ⟨?_, fun _ _ => rfl⟩
  intro S T x hST hUses
  have hEq := hAct hST hUses
  have hSchedIff :
      ValidSchedule (P.effectiveGraph S x) x.dur x.start x.makespan ↔
      ValidSchedule (P.effectiveGraph T x) x.dur x.start x.makespan := by
    constructor <;> intro hs
    · exact rule5c_schedule_relax (G := P.effectiveGraph S x) (G' := P.effectiveGraph T x)
        (fun _ _ ⟨h, hNo⟩ => ⟨h, fun c hc => hNo c ((hEq c).mp hc)⟩)
        (fun _ _ ⟨h, hNo⟩ => ⟨h, fun c hc => hNo c ((hEq c).mp hc)⟩)
        (fun _ => Nat.le_refl _) hs
    · exact rule5c_schedule_relax (G := P.effectiveGraph T x) (G' := P.effectiveGraph S x)
        (fun _ _ ⟨h, hNo⟩ => ⟨h, fun c hc => hNo c ((hEq c).mpr hc)⟩)
        (fun _ _ ⟨h, hNo⟩ => ⟨h, fun c hc => hNo c ((hEq c).mpr hc)⟩)
        (fun _ => Nat.le_refl _) hs
  constructor
  · rintro ⟨hs, hFl, hDur, hTok⟩
    exact ⟨hSchedIff.mp hs, hFl,
      fun u hNo => hDur u (fun c hc => hNo c ((hEq c).mp hc)),
      fun hNo => hTok (fun c hc => hNo c ((hEq c).mp hc))⟩
  · rintro ⟨hs, hFl, hDur, hTok⟩
    exact ⟨hSchedIff.mpr hs, hFl,
      fun u hNo => hDur u (fun c hc => hNo c ((hEq c).mpr hc)),
      fun hNo => hTok (fun c hc => hNo c ((hEq c).mpr hc))⟩

end Discover
