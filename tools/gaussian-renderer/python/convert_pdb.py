"""PDB atom model (from RCSB) -> Gaussian scene of the renderer: one round Gaussian per heavy atom,
or one per residue (its alpha carbon) with a larger sigma.

  convert_pdb.py <file.pdb> <scene.json> [--chains A,B,C] [--voxel-size 1.0] [--sigma 1.0]
                 [--per-residue] [--residue-sigma 2.5] [--hetatm] [--no-voxels] [--no-align]

Writes, next to <scene.json>:
- the scene (JSON header + .bin, with gaussian_io.write_scene);
- its voxelisation <scene>_vox_<channel>.raw (as voxelize.py), for the voxel renderer and the equivalence test;
- a display preset <scene>.display.json for the viewer and make_scene_spec.py: one pastel colour per chain,
  steep (surface-like) ramps from the measured field, cameras "whole" and "close".
Channels, as in ts16: one class channel per chain (up to three) and Raw, the summed density, last.
Orientation (block 2a): the atoms are turned so that their longest axis is +y with the wider end up, and the
second axis is x (a proper rotation, never a mirror image). The viewer's mouse control keeps +y as "up" whatever
the preset says, so the molecule has to stand along y. --no-align keeps the PDB orientation. The script prints the
ChimeraX command that turns the model the same way: then ChimeraX's starting camera (looking down -z, y up)
shows the view of the preset's "whole" camera.
Coordinates: angstrom -> continuous voxel coordinates of a box that holds the atoms plus 3 sigmas
(the kernel cut) on every side; voxel i covers [i, i + 1) and has its centre at i + 0.5.
Weights: every Gaussian the same; the field is computed once with weight 1 and all weights are divided by
its measured maximum, so the summed field peaks at 1 (the renderer clips the field to 0..1).
"""
import argparse
import json
import os
import sys

import numpy as np

from gaussian_io import write_scene
from voxelize import voxelize

# one pastel colour per chain, distinct from each other (salmon, sky blue, mint)
PASTEL = ["#f4a3a3", "#9fc5f0", "#b5e3a1"]


def read_pdb(path, chains, hetatm, per_residue):
    """Heavy atoms of the first model: (chain index, x, y, z in angstrom). Alternate locations: only ' ' or 'A'.
    HETATM (glycans, ligands; never water) only with hetatm. per_residue: only the alpha carbons of ATOM records."""
    atoms = []
    models = 0
    with open(path, encoding="ascii", errors="replace") as f:
        for line in f:
            rec = line[:6]
            if rec.startswith("MODEL"):
                models += 1
                if models > 1:
                    break
                continue
            if rec.startswith("ENDMDL"):
                break
            if rec not in ("ATOM  ", "HETATM"):
                continue
            if rec == "HETATM" and (not hetatm or line[17:20].strip() in ("HOH", "WAT", "DOD")):
                continue
            if line[16] not in (" ", "A"):
                continue
            chain = line[21]
            if chain not in chains:
                continue
            name = line[12:16].strip()
            element = line[76:78].strip().upper() if len(line) >= 78 else ""
            if not element:  # old files: the element is the first letter of the atom name
                element = name.lstrip("0123456789")[:1].upper()
            if element in ("H", "D"):
                continue
            if per_residue and not (rec == "ATOM  " and name == "CA"):
                continue
            atoms.append((chains.index(chain), float(line[30:38]), float(line[38:46]), float(line[46:54])))
    return atoms


def surface_ramps(raw, colors, n_chains):
    """Ramp options from the summed field (only where it is above 0.1, the raw threshold of the shader):
    surface = steep ramp at the 20th percentile (default), soft = wider ramp around it, core = steep at the median."""
    visible = raw[raw > 0.1]
    p20, p35, p50 = (float(v) for v in np.percentile(visible, [20, 35, 50]))
    bounds = {"surface": (p20, p20 + 0.03), "soft": (max(0.11, p20 - 0.05), p35), "core": (p50, p50 + 0.03)}
    empty = {"low": 0.9, "high": 1.0, "color": "#000000"}  # an empty channel (weight 0) never shows
    raw_ramp = {"low": 0.0, "high": 1.0, "color": "#ffffff"}  # raw channel: only scales the opacity
    ramps = {}
    for key, (lo, hi) in bounds.items():
        chains = [{"low": round(lo, 3), "high": round(min(hi, 1.0), 3), "color": colors[c]} for c in range(n_chains)]
        ramps[key] = chains + [empty] * (3 - n_chains) + [raw_ramp]
    return ramps, {"p20": round(p20, 3), "p35": round(p35, 3), "p50": round(p50, 3)}


def principal_frame(xyz):
    """Block 2a: centre and rotation (rows = new x, y, z axes) that put the longest axis of the atoms on +y,
    with the end that is wider across the axis on the + side, and the second axis on +x. z = x cross y, so
    the rotation is proper (determinant +1): the molecule is turned, never mirrored."""
    c = xyz.mean(axis=0)
    p = xyz - c
    evals, evecs = np.linalg.eigh(np.cov(p.T))
    order = np.argsort(evals)[::-1]
    long_axis, second = evecs[:, order[0]], evecs[:, order[1]]
    t = p @ long_axis  # position along the axis
    across = np.linalg.norm(p - np.outer(t, long_axis), axis=1)  # distance from the axis
    if across[t > np.percentile(t, 70)].mean() < across[t < np.percentile(t, 30)].mean():
        long_axis = -long_axis  # the wider end goes up
    if second[np.argmax(np.abs(second))] < 0:
        second = -second  # a fixed sign, so every run gives the same view
    rot = np.stack([second, long_axis, np.cross(second, long_axis)])
    return c, rot


def cameras(means, dims, fov_y=30.0):
    """Two cameras in the world space of the renderer (the box centred at the origin, half-size ratio =
    size / largest size), both with +y up and looking down -z from the front, like ChimeraX's starting
    camera (field of view 30 degrees): "whole" frames all atoms, "close" looks at the same centre from nearer."""
    size = np.asarray(dims, dtype=np.float64)
    ratio = size / size.max()
    w = (means / size * 2 - 1) * ratio
    centre = (w.min(axis=0) + w.max(axis=0)) / 2
    radius = np.linalg.norm(w - centre, axis=1).max()
    d = np.array([0.0, 0.0, 1.0])  # camera on +z, looking towards -z
    dist = 1.05 * radius / np.sin(np.radians(fov_y / 2))  # the bounding sphere fits in the view
    r = lambda v: [round(float(x), 4) for x in v]
    return {
        "whole": {"position": r(centre + d * dist), "viewCenter": r(centre), "up": [0, 1, 0], "fovY": fov_y},
        "close": {"position": r(centre + d * dist * 0.45), "viewCenter": r(centre), "up": [0, 1, 0], "fovY": fov_y},
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pdb")
    ap.add_argument("out", help="scene header to write (.json); the .bin, voxels and preset go next to it")
    ap.add_argument("--chains", default="A,B,C", help="chains to keep, one class channel each (at most 3)")
    ap.add_argument("--voxel-size", type=float, default=1.0, help="angstrom per voxel")
    ap.add_argument("--sigma", type=float, default=1.0, help="standard deviation of an atom, angstrom")
    ap.add_argument("--per-residue", action="store_true", help="one Gaussian per residue (alpha carbon)")
    ap.add_argument("--residue-sigma", type=float, default=2.5, help="standard deviation per residue, angstrom")
    ap.add_argument("--hetatm", action="store_true", help="also HETATM records of the chains (glycans, ligands)")
    ap.add_argument("--no-voxels", action="store_true", help="do not write the .raw files (the field is still computed)")
    ap.add_argument("--no-align", action="store_true", help="keep the PDB orientation (no turn to stand along y)")
    args = ap.parse_args()

    chains = args.chains.split(",")
    if not 1 <= len(chains) <= 3:
        sys.exit("--chains: one to three chains (one class channel each; channel 4 is Raw)")
    atoms = read_pdb(args.pdb, chains, args.hetatm, args.per_residue)
    if not atoms:
        sys.exit(f"no atoms of chains {args.chains} in {args.pdb}")
    a = np.array(atoms, dtype=np.float64)
    cls, xyz = a[:, 0].astype(int), a[:, 1:4]
    counts = {c: int(np.sum(cls == k)) for k, c in enumerate(chains)}
    sigma = args.residue_sigma if args.per_residue else args.sigma
    vs = args.voxel_size
    print(f"{len(a)} {'residues (alpha carbons)' if args.per_residue else 'heavy atoms'}: " +
          ", ".join(f"chain {c} {n}" for c, n in counts.items()))
    if any(n == 0 for n in counts.values()):
        print("warning: a chain has no atoms; its channel stays empty")

    # block 2a: turn the atoms so that the molecule stands along +y (wide end up); ChimeraX can do the same turn
    if args.no_align:
        centre, rot = np.zeros(3), np.eye(3)
    else:
        centre, rot = principal_frame(xyz)
        xyz = (xyz - centre) @ rot.T
    shift = -rot @ centre
    chimerax = "view matrix models #1," + ",".join(f"{v:.6f}" for row in range(3) for v in (*rot[row], shift[row]))
    print("orientation: " + ("PDB (not turned)" if args.no_align else "longest axis on +y, wider end up") +
          f"; the same in ChimeraX: {chimerax}")

    # box: the atoms plus the kernel cut (3 sigmas) on every side; angstrom -> continuous voxel coordinates
    margin = 3 * sigma
    lo = xyz.min(axis=0) - margin
    dims = np.ceil((xyz.max(axis=0) + margin - lo) / vs).astype(int)
    means = (xyz - lo) / vs
    n = len(a)
    scales = np.full((n, 3), sigma / vs)
    quats = np.tile([1.0, 0.0, 0.0, 0.0], (n, 1))  # identity (w, x, y, z): round Gaussians need no rotation
    weights = np.zeros((n, 4))
    weights[np.arange(n), cls] = 1.0  # class channel of the chain
    weights[:, 3] = 1.0  # Raw: every atom

    # the field with weight 1, then every weight divided by its measured maximum (the renderer clips to 0..1)
    header = {"volumeSize": {"x": int(dims[0]), "y": int(dims[1]), "z": int(dims[2])},
              "kernel": {"cutoffSigma": 3.0, "shifted": True}, "channels": [""] * 4}
    data = np.zeros((n, 14), dtype=np.float32)
    data[:, 0:3], data[:, 3:6], data[:, 6:10], data[:, 10:14] = means, scales, quats, weights
    print(f"volume {dims[0]} x {dims[1]} x {dims[2]} voxels of {vs} A; voxelising (seconds to a minute)…")
    vol = voxelize(header, data)
    peak = float(vol[3].max())
    weights /= peak
    vol /= peak
    print(f"summed field with weight 1: measured maximum {peak:.4g}; every weight is 1 / {peak:.4g} = {1 / peak:.4g}")

    channels = [f"Chain{c}" for c in chains] + [f"Empty{k}" for k in range(len(chains), 3)] + ["Raw"]
    header = write_scene(args.out, means.astype(np.float32), scales.astype(np.float32), quats.astype(np.float32),
                         weights.astype(np.float32), dims, channels,
                         extra={"source": "PDB", "pdb": os.path.basename(args.pdb), "chains": chains,
                                "mode": "per residue (CA)" if args.per_residue else "per heavy atom",
                                "hetatm": args.hetatm, "voxelSizeA": vs, "sigmaA": sigma, "originA": lo.round(3).tolist(),
                                "turn": {"centreA": centre.round(4).tolist(), "rotation": rot.round(6).tolist(),
                                         "chimerax": chimerax},
                                "weight": f"1 / measured maximum of the summed field ({peak:.4g})"})
    print(f"wrote {header['count']} Gaussians: {args.out} and {header['file']}")

    folder, scene = os.path.dirname(os.path.abspath(args.out)), os.path.splitext(os.path.basename(args.out))[0]
    if not args.no_voxels:
        for c, name in enumerate(channels):
            np.clip(np.rint(vol[c] * 255.0), 0, 255).astype(np.uint8).tofile(os.path.join(folder, f"{scene}_vox_{name}.raw"))
    print(f"field: max {vol[3].max():.3f}, voxels > 1: {int((vol[3] > 1).sum())}, visible (> 0.1): {int((vol[3] > 0.1).sum())}")

    ramps, percentiles = surface_ramps(vol[3], PASTEL, len(chains))
    preset = {"scene": scene, "dims": dims.tolist(), "channels": channels, "numChannels": 4, "rawVolumeChannel": 3,
              "voxels": None if args.no_voxels else f"{scene}_vox", "ramps": ramps, "defaultRamps": "surface",
              "cameras": cameras(means, dims), "defaultCamera": "whole", "fieldPercentiles": percentiles,
              "chimerax": chimerax}
    preset_path = os.path.join(folder, f"{scene}.display.json")
    with open(preset_path, "w") as f:
        json.dump(preset, f, indent=1)
    print(f"wrote {preset_path}" + ("" if args.no_voxels else f" and {scene}_vox_*.raw"))
    print("ramps (low-high): " + ", ".join(f"{k} {r[0]['low']}-{r[0]['high']}" for k, r in ramps.items()))


if __name__ == "__main__":
    main()