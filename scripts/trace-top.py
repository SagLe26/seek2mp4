"""Summarise a seek2mp4 Chromium trace (SEEK2MP4_TRACE_DIR) with Perfetto's trace processor.

Usage:  python -m pip install perfetto      (once, ideally in a venv)
        python scripts/trace-top.py <trace.pftrace> [more traces...]

Prints, per trace: busy time per thread (top-level slices), the slices with the most self time,
and how much of the GPU thread went to Skia's CPU software path masks (SoftwarePathRenderer:
a drawPath that uploads a mask with writePixels).
"""
import sys
from perfetto.trace_processor import TraceProcessor


def rows(tp, sql):
    return [tuple(r.__dict__.values()) for r in tp.query(sql)]


def show(title, data):
    print(f'== {title}')
    for r in data:
        print('  ' + ' | '.join(str(v)[:90] for v in r))


THREAD = """join thread_track tt on s.track_id = tt.id join thread t using(utid) left join process p using(upid)"""

for path in sys.argv[1:]:
    tp = TraceProcessor(trace=path)
    print(f'##### {path}')
    show('busy ms per thread (top-level slices; idle waits such as GpuVSyncThread are not CPU)', rows(tp, f"""
        select p.name, t.name, count(*), round(sum(s.dur) / 1e6, 1) ms from slice s {THREAD}
        where s.depth = 0 group by 1, 2 order by ms desc limit 15"""))
    show('self time ms (process | thread | slice | count | ms)', rows(tp, f"""
        with x as (select s.name, p.name pn, t.name tn,
                   s.dur - coalesce((select sum(c.dur) from slice c where c.parent_id = s.id), 0) self
                   from slice s {THREAD})
        select pn, tn, name, count(*), round(sum(self) / 1e6, 1) ms from x
        group by 1, 2, 3 order by ms desc limit 40"""))
    show('Skia drawPath: software mask (CPU raster + upload) vs GPU', rows(tp, """
        select exists(select 1 from slice c where c.parent_id = s.id and c.name like '%writePixels%') sw_mask,
               count(*), round(sum(dur) / 1e6, 1) ms, round(avg(dur) / 1e3, 0) avg_us
        from slice s where name = 'SurfaceDrawContext::internalDrawPath' group by 1"""))
    show('per-frame tile raster (cc RasterTask) and canvas raster', rows(tp, """
        select name, count(*), round(sum(dur) / 1e6, 1) from slice
        where name in ('RasterTask', 'RasterImplementation::RasterCHROMIUM', 'TileManager::PrepareTiles',
                       'PendingTree:waiting', 'RasterDecoderImpl::DoRasterCHROMIUM::Deserializing')
        group by 1 order by 1"""))
    tp.close()
