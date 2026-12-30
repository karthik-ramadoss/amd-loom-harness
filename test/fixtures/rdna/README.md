# RDNA Offline Compile-Report Fixtures

Generated offline with no GPU attached using `hrx-loom` **0.3.0** (`schema_version: 0`, `kind: "loom.compile_report"`).
Binary `.hsaco` outputs are not committed; their SHA-256 digests are recorded below.

## Source
`probe.loom` (public synthetic Loom IR):
- `@probe_wmma_gfx1151` / `@probe_wmma_gfx1201`: static grid `[4,1,1]`, workgroup `[32,1,1]`, 512 B LDS, 16×16 f16 wave32 WMMA (`vector<16xf16>` on `gfx1151`, `vector<8xf16>` on `gfx1201`). Saved as verbatim `--compile-report=details`.
- `@probe_lds_dyn`: dynamic grid `%groups: index` (`workload.workgroup_count` omitted by the compiler), workgroup `[32,1,1]`, 512 B LDS, compiles identically on both targets. Saved as verbatim `--compile-report=summary` to keep the four fixtures compact (~357 KiB total).

## Commands (`hrx-loom 0.3.0`)
```bash
export ROCR_VISIBLE_DEVICES="" HIP_VISIBLE_DEVICES=""
loom-format --check test/fixtures/rdna/probe.loom

loom-compile test/fixtures/rdna/probe.loom --root=@probe_wmma_gfx1151 \
  --format=amdgpu-hsaco --target=amdgpu:gfx1151 \
  --output=gfx1151-wmma.hsaco \
  --compile-report=details --compile-report-output=test/fixtures/rdna/gfx1151-wmma.report.json

loom-compile test/fixtures/rdna/probe.loom --root=@probe_wmma_gfx1201 \
  --format=amdgpu-hsaco --target=amdgpu:gfx1201 \
  --output=gfx1201-wmma.hsaco \
  --compile-report=details --compile-report-output=test/fixtures/rdna/gfx1201-wmma.report.json

loom-compile test/fixtures/rdna/probe.loom --root=@probe_lds_dyn \
  --format=amdgpu-hsaco --target=amdgpu:gfx1151 \
  --output=gfx1151-dyn-lds.hsaco \
  --compile-report=summary --compile-report-output=test/fixtures/rdna/gfx1151-dyn-lds.report.json

loom-compile test/fixtures/rdna/probe.loom --root=@probe_lds_dyn \
  --format=amdgpu-hsaco --target=amdgpu:gfx1201 \
  --output=gfx1201-dyn-lds.hsaco \
  --compile-report=summary --compile-report-output=test/fixtures/rdna/gfx1201-dyn-lds.report.json
```

## Recorded SHA-256 Digests
| File | Mode | SHA-256 |
|---|---|---|
| `probe.loom` | source | `cb10ef043119d1cb843a7e51bf72d2e61e4954892c08cbfb606b59dfbec472e0` |
| `gfx1151-wmma.report.json` | verbatim `details` | `3c6555fe0f72cc4925cd41ee891a0a2c6a168f2f3a0150202cc5fc51267bed02` |
| `gfx1201-wmma.report.json` | verbatim `details` | `fd5d6dcf285f471b839d5a0874806287b084b847d27f7c3dd972412a16040a14` |
| `gfx1151-dyn-lds.report.json` | verbatim `summary` | `279baf602a0aeda6f7749c91c97a48260f434bb3ab34b5b4afa9979453555518` |
| `gfx1201-dyn-lds.report.json` | verbatim `summary` | `1e33c8f6118aef2ab2a611b519d9384b6347184f595a95dcde9c75092a8d8f66` |
| `gfx1151-wmma.hsaco` (not committed) | `amdgpu-hsaco` | `4a4911711317a531d9d8cf1ac83a4073e38fd5f5a3ac29874b47ba6609188f83` |
| `gfx1201-wmma.hsaco` (not committed) | `amdgpu-hsaco` | `c35c797e9b02080511067d858f96c3d4ea1df516294ee36d95f58982f838f942` |
| `gfx1151-dyn-lds.hsaco` (not committed) | `amdgpu-hsaco` | `ab4a4bed4b971c70c36e185a1daee1df3a69d4837ee941150bdcfe9e9dfe9b79` |
| `gfx1201-dyn-lds.hsaco` (not committed) | `amdgpu-hsaco` | `b45adf5858286e0a79189629949cde36af9261d02b40b52286686c412e5e5032` |
