"""Command line: ``lhzn-blue-jobs {history,live,latest,fields,shelf,shelf-doppio,shelf-wind,shelf-waves,shelf-mur,snapshot,hfradar,forecast,forecast-backfill,gfs-backfill,hrdps-backfill,hrrr-wind-backfill,import-verification,import-archive,import-waves,import-weather} --out <store>``.

``live`` and ``history`` also refresh the shore stations (``shore.json``, ``shore-history.json``) and the
rivers (``rivers.json``, ``rivers-history.json``) after the buoys; a failure there is logged and never stops
the buoy files from publishing.
"""

from __future__ import annotations

import argparse
import logging
import sys
import os
import time
from datetime import datetime
from pathlib import Path

from . import build, ledger, merlin, outages, rivers, shore, tides, turbidity, usgs_tidal, waves, weather


def _main() -> None:
    parser = argparse.ArgumentParser(prog="lhzn-blue-jobs")
    parser.add_argument("command", choices=["history", "live", "latest", "fields", "shelf", "shelf-doppio", "shelf-wind", "shelf-waves", "shelf-mur", "waves-days", "held-days", "forecast-days", "shelf-days", "shelf-prov", "shelf-sst", "shelf-obs", "shelf-pane", "shelf-week", "station-panes", "snapshot", "forecast", "forecast-backfill", "gfs-backfill", "hrdps-backfill", "hrrr-history-seed", "hrrr-wind-backfill", "panels", "region-live", "region-daily", "region-wind", "region-fleet", "region-ndbc-backfill", "import-verification", "import-archive", "import-waves", "import-weather", "hfradar", "reliability", "shelf-currents-registry", "shelf-currents-history", "shelf-currents-publish", "shelf-currents-upstream", "shelf-currents-fill"])
    parser.add_argument(
        "--out",
        default=os.environ.get("LHZN_BLUE_OUT", "out"),
        help="local directory or gs://bucket[/prefix] (env LHZN_BLUE_OUT)",
    )
    parser.add_argument("--with-depths", action="store_true", help="shelf-days: also at the shelf's fixed depths (at most 7 days)")
    parser.add_argument("--redo", action="store_true", help="shelf-sst: compare again the days that already have the satellite comparison")
    parser.add_argument(
        "--span",
        help="shelf-days, shelf-prov, shelf-sst, shelf-obs, shelf-week: past UTC days FIRST:LAST (YYYY-MM-DD:YYYY-MM-DD, inclusive) for the shelf's day archive; hrrr-wind-backfill: the days of the map's HRRR wind day files to fill (tile store); shelf-mur: past MUR days for the shelf's SST time bar (tile store); region-ndbc-backfill: past days of the region's NDBC buoys' water temperature (ndbc-history.json); shelf-currents-fill: the past days to compare with the operators' archives",
    )
    parser.add_argument(
        "--archive-dir",
        type=Path,
        help="import-archive, import-waves, import-weather: directory of <vintage>/<dataset>.h5; "
        "import-verification: directory of saved <DATASET>_MET.csv.gz",
    )
    parser.add_argument(
        "--to",
        default=os.environ.get("LHZN_BLUE_SNAPSHOTS"),
        help="snapshot: local directory or gs://bucket/prefix for the saved copies (env LHZN_BLUE_SNAPSHOTS)",
    )
    parser.add_argument(
        "--forecasts",
        default=os.environ.get("LHZN_BLUE_FORECASTS"),
        help="forecast: local directory or gs://bucket/prefix for the HRRR archive (env LHZN_BLUE_FORECASTS)",
    )
    parser.add_argument(
        "--nwps",
        default=os.environ.get("LHZN_BLUE_NWPS"),
        help="forecast: local directory or gs://bucket/prefix for the NWPS wave model archive (env LHZN_BLUE_NWPS)",
    )
    parser.add_argument(
        "--necofs-waves",
        default=os.environ.get("LHZN_BLUE_NECOFS_WAVES"),
        help="forecast: local directory or gs://bucket/prefix for the NECOFS wave runs read (env LHZN_BLUE_NECOFS_WAVES)",
    )
    parser.add_argument(
        "--panels",
        default=os.environ.get("LHZN_BLUE_PANELS_ARCHIVE"),
        help="panels: local directory or gs://bucket/prefix for the panel images as fetched (env LHZN_BLUE_PANELS_ARCHIVE)",
    )
    parser.add_argument(
        "--hfradar",
        default=os.environ.get("LHZN_BLUE_HFRADAR"),
        help="hfradar, snapshot: local directory or gs://bucket/prefix for the HF radar archive (env LHZN_BLUE_HFRADAR); "
        "hfradar defaults to forcingkit's cache",
    )
    parser.add_argument("--start", help="forecast-backfill, gfs-backfill, hrdps-backfill: first cycle, UTC (e.g. 2024-01-01T00); hfradar: first day, or 'all'")
    parser.add_argument("--end", help="forecast-backfill, gfs-backfill, hrdps-backfill: last cycle, UTC; hfradar: last day")
    parser.add_argument("--box", help="shelf-week: the 3D box (shelf_pane.BOXES and ARCHIVE_BOXES: veatch, pioneer, slope)")
    parser.add_argument("--region", default="piscataqua-region",
                        help="region-*: the region's registry, stations/<region>.json (piscataqua-region, northeast-shelf)")
    parser.add_argument("--model", choices=["hrrr", "gfs", "hrdps"], default="hrrr", help="import-verification: the model to score (default hrrr)")
    parser.add_argument("--forecast-model", choices=["hrrr", "gfs", "nwps", "necofs", "hfradar", "necofs-hindcast"],
                        help="forecast-days with --span: the model to backfill (hfradar: the radar's days, from the server; "
                        "necofs-hindcast: SMAST's daily history at the radar cells)")
    parser.add_argument("--since", help="waves-days: fold in the archived runs from this day on (YYYY-MM-DD; default 9 days back)")
    parser.add_argument("--vintage", help="import-archive: fallback snapshot folder when stations.json names none")
    parser.add_argument("--full", action="store_true", help="live: refetch the whole 45-day window")
    parser.add_argument("--fold-only", action="store_true", help="reliability: fold the ledger without reading the archives")
    parser.add_argument("--refetch", help="reliability: count these series' months again from upstream, then fold "
                        "(comma-separated src/ds patterns, e.g. ndbc/44*,coops/8516945*; months from --start to --end, YYYY-MM)")
    parser.add_argument("--currents-cache", default=os.environ.get("LHZN_BLUE_CURRENTS_CACHE", str(Path.home() / ".cache" / "lhzn-blue" / "shelf-currents")),
                        help="shelf-currents-*: the first pass's chunks, request log and metadata cache (env LHZN_BLUE_CURRENTS_CACHE)")
    parser.add_argument("--budget", type=int, help="shelf-currents-history: at most this many requests this run")
    parser.add_argument("--only", help="shelf-currents-*: comma-separated station ids (default all)")
    parser.add_argument("--write", action="store_true", help="shelf-currents-fill: add the missing hours to the year files (default: a dry run)")
    parser.add_argument("--refetch-from", help="shelf-currents-history: fetch the months from this day's on again (YYYY-MM-DD), "
                                               "before publishing a pass that took hours")
    parser.add_argument("--profiles-from", help="shelf-currents-history: PORTS meters' past at their real-time bin only, "
                        "every bin from this day on (YYYY-MM-DD; default every bin throughout)")
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args()
    ledger.start(args.command)
    # The region jobs and hfradar never read the Sound's LISICOS server: a budget of 0 makes a stray call fail instead of sending.
    merlin.set_budget(0 if args.command.startswith("region-") or args.command == "hfradar" else merlin.BUDGETS.get(args.command, merlin.DEFAULT_BUDGET))
    merlin.set_job(args.command)
    logging.basicConfig(
        level=logging.INFO if args.verbose else logging.WARNING,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    store = build.Store(args.out)
    if args.command == "history":
        build.history(store)
        store.write_json("v1/history-waves.json", waves.history(store), max_age=3600)
        _shore(lambda: store.write_json("v1/history-met.json", weather.history(store), max_age=3600), "weather")
        _shore(lambda: _verify(store), "verification")
        _shore(lambda: _verify(store, "gfs"), "gfs verification")  # nothing until import-verification --model gfs
        _shore(lambda: _verify(store, "hrdps"), "hrdps verification")  # nothing until import-verification --model hrdps
        _shore(lambda: store.write_json("v1/history-turbidity.json", turbidity.history(store), max_age=3600), "turbidity")
        _shore(lambda: store.write_json(
            "v1/shore-history.json", shore.history(store.read_json("v1/shore-history.json"), build.now_utc()), max_age=3600
        ))
        _shore(lambda: store.write_json("v1/shore-tides.json", tides.build(), max_age=3600), "tides")
        _shore(lambda: __import__("lhzn_blue_jobs.advisories", fromlist=["publish"]).publish(store), "advisories")
        _shore(lambda: store.write_json(
            "v1/rivers-history.json", rivers.history(store.read_json("v1/rivers-history.json")), max_age=3600
        ), "rivers")
    elif args.command == "live":
        build.live(store, full=args.full)
        _shore(lambda: store.write_json(
            "v1/shore.json", shore.live(store.read_json("v1/shore.json"), build.now_utc(), full=args.full), max_age=300
        ))
        _shore(lambda: store.write_json("v1/rivers.json", rivers.live(store.read_json("v1/rivers.json")), max_age=300), "rivers")
        _shore(lambda: __import__("lhzn_blue_jobs.asos", fromlist=["publish"]).publish(store), "coastal airports")
        _shore(lambda: _usgs_fit(store), "usgs-tidal fit")  # monthly: only when the saved fit is a month old
        _shore(lambda: store.write_json("v1/usgs-tidal.json", usgs_tidal.live(
            store.read_json("v1/usgs-tidal.json"), store.read_json("v1/archive/usgs-tidal-pred.json")
        ), max_age=300), "usgs-tidal")
        _shore(lambda: store.write_json(
            "v1/advisories-now.json", __import__("lhzn_blue_jobs.advisories", fromlist=["now"]).now(), max_age=300
        ), "advisories-now")
        _shore(lambda: __import__("lhzn_blue_jobs.panels", fromlist=["failover"]).failover(store, args.panels), "panels failover")
    elif args.command == "latest":
        # The 15-minute refresh between hourly runs: the buoys' water and weather only.
        build.live(store, quick=True)
        _shore(lambda: __import__("lhzn_blue_jobs.panels", fromlist=["failover"]).failover(store, args.panels), "panels failover")
    elif args.command == "fields":
        from . import fields  # forcingkit is needed only here

        _failed.extend(fields.publish(store))
    elif args.command == "shelf":
        # The stations' 3D windows (station_pane.py): NECOFS about each station in stations/station-3d.json, to the tile
        # store. First, within station_pane.BUDGET_S, so the long shelf step cannot leave them out.
        from . import shelf, station_pane, tiles  # shelf: the Northeast U.S. Shelf, to the same store

        ends = time.monotonic() + shelf.RUN_BUDGET_S
        ts = tiles.store_for(store.root)
        if ts is not None:
            _shore(lambda: _failed.extend(station_pane.publish(ts)), "station panes")
        _failed.extend(shelf.publish(store, run_deadline=ends))
    elif args.command == "shelf-doppio":
        from . import shelf  # DOPPIO's second try of the day: reads only what the shelf job could not get from Rutgers

        _failed.extend(shelf.catch_up(store, run_deadline=time.monotonic() + shelf.CATCH_UP_BUDGET_S))
    elif args.command == "station-panes":
        from . import station_pane, tiles  # the stations' 3D windows alone, by hand (the shelf job runs them daily)

        ts = tiles.store_for(store.root)
        if ts is None:
            parser.error("station-panes needs a tile store (LHZN_BLUE_TILES or a local --out)")
        _failed.extend(station_pane.publish(ts))
    elif args.command == "shelf-waves":
        from . import shelf_waves  # GFS-Wave over the shelf alone, by hand (the shelf-wind job runs it after the wind)

        _failed.extend(shelf_waves.publish(store))
    elif args.command == "shelf-mur":
        from . import shelf_mur  # MUR SST over the shelf alone, by hand (the shelf-wind job runs it after the waves)

        if args.span:  # past days for the time bar, e.g. --span 2026-09-12:2026-12-07
            if ":" not in args.span:
                parser.error("shelf-mur --span needs FIRST:LAST")
            first, last = args.span.split(":", 1)
            _failed.extend(shelf_mur.backfill(store, first, last))
        else:
            _failed.extend(shelf_mur.publish(store))
    elif args.command == "shelf-wind":
        from . import shelf_wind  # HRRR and GFS 10 m wind over the shelf, to the tile store

        _failed.extend(shelf_wind.publish(store))
        from . import shelf_waves  # GFS-Wave over the shelf, to the same tile store, from the same cycles

        _shore(lambda: _failed.extend(shelf_waves.publish(store)), "shelf waves")
        from . import shelf_mur  # MUR SST over the shelf for the map, written only when MUR posts a new day

        _shore(lambda: _failed.extend(shelf_mur.publish(store)), "shelf sst")
        # The waves' past and future by day, for the Waves maps (waves_days.py), to the same tile store.
        from . import tiles, waves_days

        _shore(lambda: _failed.extend(waves_days.publish(tiles.store_for(store.root), args.nwps, args.necofs_waves)), "waves days")
        # The Sound's HRRR wind by day (hrrr_grid.publish_days), then each waterway's list of days held (held_days.py).
        from . import held_days, hrrr_grid

        _shore(lambda: _failed.extend(hrrr_grid.publish_days(tiles.store_for(store.root), store)), "hrrr wind days")
        _shore(lambda: _failed.extend(held_days.publish(tiles.store_for(store.root), store)), "held days")
        # The forecast runs in the KV page files, by day of issue (forecast_days.py), for the plots as they stood.
        from . import forecast_days

        _shore(lambda: _failed.extend(forecast_days.publish(tiles.store_for(store.root), store)), "forecast days")
    elif args.command == "forecast-days":
        from . import forecast_days, tiles

        ts = tiles.store_for(store.root)
        if args.span:  # a backfill from our archives, e.g. --forecast-model hrrr --span 2026-11-20:2026-11-30
            if ":" not in args.span or not args.forecast_model:
                parser.error("forecast-days --span FIRST:LAST needs --forecast-model")
            first, last = args.span.split(":", 1)
            root = {"hrrr": args.forecasts, "gfs": args.forecasts, "nwps": args.nwps, "necofs": args.necofs_waves, "hfradar": None,
                    "necofs-hindcast": store}[args.forecast_model]  # the hindcast reads the radar layer's cells from KV
            forecast_days.backfill(ts, args.forecast_model, first, last, root)
        else:  # the KV page files' runs, as the shelf-wind job copies them
            _failed.extend(forecast_days.publish(ts, store))
    elif args.command == "held-days":
        from . import held_days, tiles  # by hand, e.g. after a backfill

        _failed.extend(held_days.publish(tiles.store_for(store.root), store))
    elif args.command == "waves-days":
        from . import tiles, waves_days  # by hand, e.g. a backfill: --since 2026-11-20

        since = datetime.strptime(args.since, "%Y-%m-%d") if args.since else None
        _failed.extend(waves_days.publish(tiles.store_for(store.root), args.nwps, args.necofs_waves, since=since))
    elif args.command == "shelf-days":
        from . import shelf

        if not args.span or ":" not in args.span:
            parser.error("shelf-days needs --span FIRST:LAST")
        first, last = args.span.split(":", 1)
        _failed.extend(shelf.backfill(store, first, last, depths=args.with_depths))
    elif args.command == "shelf-prov":
        from . import shelf

        if not args.span or ":" not in args.span:
            parser.error("shelf-prov needs --span FIRST:LAST")
        first, last = args.span.split(":", 1)
        _failed.extend(shelf.refresh_prov(store, first, last))
    elif args.command == "shelf-sst":
        from . import shelf  # satellite night SST against archived days that lack it (shelf_sst.py)

        if not args.span or ":" not in args.span:
            parser.error("shelf-sst needs --span FIRST:LAST")
        first, last = args.span.split(":", 1)
        _failed.extend(shelf.sst_backfill(store, first, last, redo=args.redo))
    elif args.command == "shelf-pane":
        from . import shelf_pane, tiles  # the 3D boxes alone (the shelf job runs them after the 2D files)

        ts = tiles.store_for(store.root)
        if ts is None:
            parser.error("shelf-pane needs a tile store (LHZN_BLUE_TILES or a local --out)")
        summary = shelf_pane.publish(ts, build.now_utc())
        print(summary)
        _failed.extend(f"shelf pane {b} {k}: {s['error']}" for b, m in summary.items() for k, s in m.items() if "error" in s)
    elif args.command == "shelf-week":
        from datetime import date

        from . import shelf_pane, tiles  # an archived week in a 3D box, with the moorings' profiles (one-off)

        ts = tiles.store_for(store.root)
        if ts is None:
            parser.error("shelf-week needs a tile store (LHZN_BLUE_TILES or a local --out)")
        box = shelf_pane.box_for(args.box or "")
        if box is None or not args.span or ":" not in args.span:
            keys = ", ".join(b.key for b in shelf_pane.BOXES + shelf_pane.ARCHIVE_BOXES)
            parser.error(f"shelf-week needs --box ({keys}) and --span FIRST:LAST")
        first, last = args.span.split(":", 1)
        summary = shelf_pane.publish_week(ts, box, first, (date.fromisoformat(last) - date.fromisoformat(first)).days + 1)
        print(summary)
        _failed.extend(f"shelf week {box.key} {k}: {s['error']}" for k, s in summary.items() if "error" in s)
    elif args.command == "shelf-obs":
        from . import shelf_obs  # measured currents (OOI Pioneer) beside the archived days' models
        if not args.span:
            parser.error("shelf-obs needs --span FIRST:LAST")
        first, last = args.span.split(":", 1)
        _failed.extend(shelf_obs.backfill(store, first, last))
    elif args.command.startswith("shelf-currents"):
        _failed.extend(_shelf_currents(args, store))
    elif args.command == "forecast":
        from . import forecast  # forcingkit's HRRR reader is needed only here

        if not args.forecasts:
            parser.error("forecast needs --forecasts (or LHZN_BLUE_FORECASTS)")
        done = forecast.archive(store, args.forecasts)
        logging.getLogger("lhzn_blue_jobs.forecast").info("cycles archived: %s", done or "none new")
        _shore(lambda: logging.getLogger("lhzn_blue_jobs.gfs").info(
            "GFS cycles archived: %s", __import__("lhzn_blue_jobs.gfs", fromlist=["archive"]).archive(store, args.forecasts) or "none new"), "gfs")
        _shore(lambda: logging.getLogger("lhzn_blue_jobs.hrdps").info(
            "HRDPS runs archived: %s", __import__("lhzn_blue_jobs.hrdps", fromlist=["archive"]).archive(store, args.forecasts) or "none new"), "hrdps")
        _shore(lambda: __import__("lhzn_blue_jobs.hrrr_grid", fromlist=["publish"]).publish(store), "hrrr grid")
        _shore(lambda: __import__("lhzn_blue_jobs.model_grids", fromlist=["publish"]).publish(store), "model grids")
        _shore(lambda: __import__("lhzn_blue_jobs.nwps", fromlist=["publish"]).publish(store, args.nwps), "nwps")
        _shore(lambda: __import__("lhzn_blue_jobs.wave_grids", fromlist=["publish"]).publish(store, archive_root=args.necofs_waves), "wave grids")
        _shore(lambda: __import__("lhzn_blue_jobs.hrrr_history", fromlist=["update"]).update(store), "hrrr history")
        _shore(lambda: __import__("lhzn_blue_jobs.phase", fromlist=["publish"]).publish(store), "current phase")
        _shore(lambda: __import__("lhzn_blue_jobs.rips", fromlist=["publish"]).publish(store), "charted rips")
        _shore(lambda: __import__("lhzn_blue_jobs.hfradar", fromlist=["publish"]).publish(store), "hfradar layer")
    elif args.command == "hrrr-history-seed":
        from . import hrrr_history

        if not args.forecasts:
            parser.error("hrrr-history-seed needs --forecasts (the HRRR archive, readable with your credentials)")
        hrrr_history.seed(store, args.forecasts)
    elif args.command == "hrrr-wind-backfill":
        from . import hrrr_grid

        from . import tiles

        # By hand, requested days: the day files in the tile store, e.g. --span 2026-09-14:2026-09-14.
        if not args.span or ":" not in args.span:
            parser.error("hrrr-wind-backfill needs --span FIRST:LAST")
        first, last = args.span.split(":", 1)
        hrrr_grid.backfill_days(tiles.store_for(store.root), store, first, last)
    elif args.command.startswith("region-"):
        # The region waterways (region.py), run as their own jobs so the Sound's are never held up by them:
        # region-live hourly; region-daily (the rivers' record, then the currents and SST); region-wind every 3 hours
        # (for the Northeast Shelf: the buoys' HRRR forecast and the fleet's bottom temperatures); region-fleet alone.
        from . import region

        if args.region != "piscataqua-region":
            region.use(args.region)
        if args.command == "region-live":
            _failed.extend(region.live(store))
        elif args.command == "region-ndbc-backfill":  # by hand, e.g. --region northeast-shelf --span 2024-12-10:2026-12-10
            if not args.span or ":" not in args.span:
                parser.error("region-ndbc-backfill needs --span FIRST:LAST")
            first, last = args.span.split(":", 1)
            _failed.extend(region.ndbc_backfill(store, first, last))
        elif args.command == "region-fleet":
            _failed.extend(region.fleet(store))
        elif args.command == "region-daily":
            _failed.extend(region.daily(store))
            _failed.extend(region.publish_fields(store))
        else:
            _failed.extend(region.publish_wind(store))
    elif args.command == "panels":
        from . import panels  # Tesseract is needed only here

        out = panels.publish(store, args.panels)
        logging.getLogger("lhzn_blue_jobs.panels").info(
            "panels: %s", {k: v.get("status") for k, v in out.get("health", {}).items()})
    elif args.command == "forecast-backfill":
        from . import forecast

        if not (args.forecasts and args.start and args.end):
            parser.error("forecast-backfill needs --forecasts, --start and --end")
        task = int(os.environ.get("CLOUD_RUN_TASK_INDEX", 0))
        tasks = int(os.environ.get("CLOUD_RUN_TASK_COUNT", 1))
        forecast.backfill(args.forecasts, args.start, args.end, task, tasks)
    elif args.command == "gfs-backfill":
        from . import gfs

        # Past GFS cycles (00 and 12 UTC) at the verification leads, run on the forecast-backfill job with these args.
        if not (args.forecasts and args.start and args.end):
            parser.error("gfs-backfill needs --forecasts, --start and --end")
        gfs.backfill(args.forecasts, args.start, args.end, int(os.environ.get("CLOUD_RUN_TASK_INDEX", 0)), int(os.environ.get("CLOUD_RUN_TASK_COUNT", 1)))
    elif args.command == "hrdps-backfill":
        from . import hrdps

        # Past HRDPS runs at the verification leads while the Datamart keeps them (30 days), run on the
        # forecast-backfill job with these args.
        if not (args.forecasts and args.start and args.end):
            parser.error("hrdps-backfill needs --forecasts, --start and --end")
        hrdps.backfill(args.forecasts, args.start, args.end, int(os.environ.get("CLOUD_RUN_TASK_INDEX", 0)), int(os.environ.get("CLOUD_RUN_TASK_COUNT", 1)))
    elif args.command == "import-verification":
        from . import verify

        if not (args.forecasts and args.archive_dir):
            parser.error("import-verification needs --forecasts (a local copy of the archive) and --archive-dir")
        model = verify.MODELS[args.model]
        verify.seed(store, Path(args.forecasts), args.archive_dir, model)
        verify.update(store, model)
    elif args.command == "snapshot":
        from . import snapshot

        if not args.to:
            parser.error("snapshot needs --to (or LHZN_BLUE_SNAPSHOTS)")
        manifest = snapshot.snapshot(args.to)
        # The manifest lists every dataset not saved; only faults fail the run (a quiet server is an outage).
        _failed.extend(f["dataset"] for f in manifest["failed"] if not f.get("outage"))
        if args.hfradar:  # the Sound's HF radar days since the last run (the server keeps about 92 days)
            _shore(lambda: _hfradar(args.hfradar), "hfradar")
    elif args.command == "hfradar":  # without --hfradar, into forcingkit's cache (FORCINGKIT_CACHE_DIR/hfradar)
        _shore(lambda: _hfradar(args.hfradar, args.start, args.end), "hfradar")
    elif args.command == "reliability":
        from . import reliability  # the receipt ledger folded into per-source, per-day measures (LEDGER_STORE)

        if not os.environ.get(ledger.ENV):
            parser.error(f"reliability needs {ledger.ENV}")
        if args.refetch:
            if not (args.start and args.end):
                parser.error("reliability --refetch needs --start and --end (YYYY-MM)")
            pats = [p.strip() for p in args.refetch.split(",") if p.strip()]
            _failed.extend(reliability.run(build.now_utc(), refetch=(pats, args.start, args.end)))
        else:
            _failed.extend(reliability.run(build.now_utc(), audit_sources=not args.fold_only))
    elif args.command == "import-weather":
        if not args.archive_dir:
            parser.error("import-weather needs --archive-dir")
        weather.import_weather(store, args.archive_dir)
    elif args.command == "import-waves":
        if not args.archive_dir:
            parser.error("import-waves needs --archive-dir")
        waves.import_waves(store, args.archive_dir)
    else:
        if not args.archive_dir:
            parser.error("import-archive needs --archive-dir")
        build.import_archive(store, args.archive_dir, args.vintage)
    # The run shows as failed, though everything that could be written was, only for a fault: a source with no data
    # (an outage) is logged as a warning and the previous files stay (outages.py).
    if _failed:
        sys.exit(1)


_failed: list[str] = []


def _verify(store: build.Store, model: str = "hrrr") -> None:
    from . import verify  # pandas only; kept out of the other jobs' imports

    verify.update(store, verify.MODELS[model])


def _hfradar(root: str | None, start: str | None = None, end: str | None = None) -> None:
    from . import hfradar  # forcingkit's HF radar fetcher (xarray, OPeNDAP) is needed only here

    written = hfradar.archive(root, start, end)
    logging.getLogger("lhzn_blue_jobs.hfradar").info("HF radar days written: %s", {g: len(n) for g, n in written.items()})


def _usgs_fit(store: build.Store) -> None:
    """The USGS gauges' tide predictions, refitted monthly (see usgs_tidal)."""
    if usgs_tidal.fit_due(store.read_json("v1/archive/usgs-tidal-pred.json")):
        store.write_json("v1/archive/usgs-tidal-pred.json", usgs_tidal.fit(), max_age=3600)


def _shore(step, what: str = "shore") -> None:
    """Run a secondary step; on failure log it and carry on with the rest. A fault exits non-zero at the end; an
    outage (the source had no data) is a warning only."""
    try:
        step()
    except Exception as exc:  # the buoy files are already written
        outages.record(_failed, what, exc, logging.getLogger(f"lhzn_blue_jobs.{what}"))


def _shelf_currents(args, store) -> list[str]:
    """shelf-currents-registry (stations/shelf-currents.json from the operators' metadata), shelf-currents-history
    (the resumable first pass), shelf-currents-publish (year files and the station list on the tile store),
    shelf-currents-upstream (the pass's month counts for the coverage page, in the ledger store, LEDGER_STORE) and
    shelf-currents-fill (hours the year files lack and the operators now hold; a dry run unless --write)."""
    import json

    import pandas as pd

    from . import shelf_currents as sc, tiles

    cache = Path(args.currents_cache)
    client = sc.Client(cache=cache)
    log = logging.getLogger("lhzn_blue_jobs.shelf_currents")
    if args.command == "shelf-currents-registry":
        from . import shelf_currents_registry

        held = json.loads(sc.REGISTRY.read_text()) if sc.REGISTRY.exists() else None
        doc = shelf_currents_registry.merge(held, shelf_currents_registry.build(client))
        sc.REGISTRY.write_text(json.dumps(doc, indent=1) + "\n")
        log.warning("registry written: %s (%s)", sc.REGISTRY, client.summary())
        return []
    stations = sc.load()
    if args.only:
        keep = set(args.only.split(","))
        stations = [s for s in stations if s["id"] in keep]
    if args.command == "shelf-currents-fill":
        from . import shelf_currents_fill as fill

        if not args.span:
            return ["shelf currents fill: --span FIRST:LAST is needed"]
        first, last = fill.span_days(args.span, pd.Timestamp.now(tz="UTC").date())
        ts = tiles.store_for(store.root) if args.write else fill.PublicTiles(client)
        if ts is None:
            return ["shelf currents: no tile store configured (LHZN_BLUE_TILES)"]
        if not args.only:
            stations = [s for s in stations if s.get("status") == "live" and s["src"] in fill.SOURCES]
        reports, faults = fill.run(ts, stations, first, last, client, do_write=args.write)
        for r in reports:
            print(json.dumps({"write": args.write, **r}))
        log.warning("shelf currents fill: %s", client.summary())
        return faults
    p = sc.Pass(cache, client)
    if args.command == "shelf-currents-history":
        profiles_from = pd.Timestamp(args.profiles_from, tz="UTC") if args.profiles_from else None
        got = p.run(stations, pd.Timestamp.now(tz="UTC"), budget=args.budget, profiles_from=profiles_from,
                    refetch_from=pd.Timestamp(args.refetch_from, tz="UTC") if args.refetch_from else None)
        log.warning("shelf currents pass: %s; %s", got, client.summary())
        return [f"shelf currents: {got['failed']} units failed"] if got["failed"] else []
    if args.command == "shelf-currents-publish":
        ts = tiles.store_for(store.root)
        if ts is None:
            return ["shelf currents: no tile store configured (LHZN_BLUE_TILES)"]
        log.warning("shelf currents published: %s", sc.publish(ts, p, stations, merge=bool(args.only)))
        return []
    if args.command == "shelf-currents-upstream":
        from . import ledger, reliability, sources_registry

        root = os.environ.get(ledger.ENV, "").strip()
        if not root:
            return [f"shelf currents: no ledger store configured ({ledger.ENV})"]
        ids = {s["id"] for s in stations}
        rows = [r for r in sources_registry.shelf_currents() if r.extra.get("station_id") in ids]
        fetched = pd.Timestamp.now(tz="UTC").strftime("%Y-%m-%dT%H:%M:%SZ")
        log.warning("shelf currents upstream months written: %d", sc.write_upstream(reliability.Files(root), p, rows, fetched))
        return []
    raise SystemExit(f"unknown command {args.command}")


def main() -> None:
    """The jobs' entry point: the command, then a line with the run's requests to the LISICOS server."""
    try:
        _main()
    finally:
        logging.getLogger("lhzn_blue_jobs.merlin").warning(merlin.summary())
        ledger.flush()  # the run's polls (ledger.py); never raises


if __name__ == "__main__":
    main()
