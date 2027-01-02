# What a kernel compiles to

```bash
loom-pi kernel FILE.loom --target gfx1201                       # every kernel of the file
loom-pi kernel NEW.loom@KERNEL --target gfx1201 --vs OLD.loom   # and what changed
loom-pi kernel REPORT.json                                      # a compile report that is there
```

It compiles offline (no GPU, one compiler at a time, with the memory limit of other offline builds) and prints one table:

```
kernel     target   VGPR       SGPR  occ%      LDS B  spills  instr       VALU  WMMA  gload  gstore  LDS ops  drains  code B  limited by
moe_dn_v5  gfx1201  136 (+16)    36  62 (-13)   8192       0  3884 (+74)  1788    14     79      56       72     140   21312  vgpr
moe_dn_v5: up to 144 VGPRs keep this occupancy, 120 or fewer give the next
```

- The numbers are the compile report's. They count the code, not what runs, and none of them is a speed.
- `?` is not in the report (`null` with `--json`). It is never 0.
- VALU leaves out plain register moves and matrix instructions, as the report does. WMMA counts both matrix forms.
- The registers that keep or raise the occupancy follow from the pool and its allocation step, which the report gives.
- `--vs` pairs kernels by name and target, or the only one on each side. Both sides get the same flags.

What a kernel only declares (`func.decl`, `template.decl`, `global.*.decl`) is linked in from the files around it, its
`program` folder or its own, where exactly one of them defines it. Two definitions are not chosen between: name one with
`--library FILE`. Config values are given as the compiler takes them: `--flag --config=KEY=VALUE` or
`--flag --config-file=FILE`. `--keep DIR` leaves the artifacts and reports there, for `loom-compile-report show` and a
disassembler.

## When it does not compile

The compiler's diagnostics come back with their class. It says who has to act, and keeps a failed compile from being taken
for a failed idea:

| class | the compiler's domains | what follows |
|---|---|---|
| invalid | PARSE, TYPE, SHAPE, SYMBOL, DOMINANCE, STRUCTURE, ENCODING | the source is wrong |
| unproven | SUBRANGE | an access is out of bounds, or its range is not stated |
| unsupported | TARGET, AMDGPU, LOWERING, BACKEND | this form is not lowered: another form, or a gap in the compiler. Nothing about the hardware |
| limit | the TARGET and AMDGPU codes for a limit | the kernel is too large for the target: workgroup size, local or scratch memory |
| mismatch | EXPECT | a check of the values failed |
| request | COMPILE, and codes for a missing definition or config value | the command lacks something; the kernel was not judged |
| unresolved | any other | read the message |

An undefined value whose own line has an error is counted with that error. A gap in the compiler that comes back goes on
the harness's list with its code and kernels (`loom_improve`).

The code is `lib/kernelreport.ts`, `lib/loomdiag.ts` and, for the reading of reports, `lib/rdna/evidence.ts`.
