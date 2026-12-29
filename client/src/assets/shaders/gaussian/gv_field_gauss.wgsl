// Field module: the four channels are sums of 3D Gaussians, found through a
// uniform grid over the texture space [0, 1]^3 (see gaussianScene.ts).

struct GaussGrid {
	dims: vec3<u32>,
	count: u32,
	// squared Mahalanobis distance at which the kernel is cut
	cutoffQ: f32,
	// kernel = (exp(-q / 2) - kernelShift) * kernelNorm, zero at the cut
	kernelShift: f32,
	kernelNorm: f32,
	reserved: f32,
}

struct Gaussian {
	// mean in texture space
	mean: vec4<f32>,
	// inverse covariance in texture space: xx, xy, xz, yy
	ic0: vec4<f32>,
	// yz, zz, unused, unused
	ic1: vec4<f32>,
	// one weight per channel
	weights: vec4<f32>,
}

@group(1) @binding(0)
var<uniform> gaussGrid: GaussGrid;

@group(1) @binding(1)
var<storage, read> gaussians: array<Gaussian>;

// (offset, count) into gaussGridIndices for every grid cell
@group(1) @binding(2)
var<storage, read> gaussGridCells: array<vec2<u32>>;

@group(1) @binding(3)
var<storage, read> gaussGridIndices: array<u32>;

fn gaussCellAt(pos: vec3<f32>) -> vec2<u32> {
	let dims = vec3<f32>(gaussGrid.dims);
	let c = vec3<u32>(clamp(pos * dims, vec3<f32>(0.0), dims - 1.0));
	return gaussGridCells[c.x + gaussGrid.dims.x * (c.y + gaussGrid.dims.y * c.z)];
}

// Task A3: two visibility bits per cell, 16 cells per u32 (gv_cell_visibility.comp.wgsl)
@group(1) @binding(7)
var<storage, read> gaussCellBits: array<u32>;

// The two bits of the cell around pos: bit 0 "visible", bit 1 "not empty".
fn gaussCellBitsAt(pos: vec3<f32>) -> u32 {
	let dims = vec3<f32>(gaussGrid.dims);
	let c = vec3<u32>(clamp(pos * dims, vec3<f32>(0.0), dims - 1.0));
	let i = c.x + gaussGrid.dims.x * (c.y + gaussGrid.dims.y * c.z);
	return (gaussCellBits[i >> 4u] >> ((i & 15u) * 2u)) & 3u;
}

// Bit 0 of the cell around pos: false only if no ray sample in the cell can pass the
// influence test of gv_march.fs.wgsl with the current transfer functions.
fn fieldVisibleAt(pos: vec3<f32>) -> bool {
	return (gaussCellBitsAt(pos) & 1u) != 0u;
}

// Bit 1 of the cell around pos: false only if occluderAt() of gv_lighting.wgsl
// returns 0 everywhere in the cell with the current transfer functions.
fn fieldNotEmptyAt(pos: vec3<f32>) -> bool {
	return (gaussCellBitsAt(pos) & 2u) != 0u;
}

fn gaussKernel(mean: vec3<f32>, ic0: vec4<f32>, ic1: vec4<f32>, pos: vec3<f32>) -> f32 {
	let d = pos - mean;
	let q = d.x * (ic0.x * d.x + 2.0 * (ic0.y * d.y + ic0.z * d.z))
		+ d.y * (ic0.w * d.y + 2.0 * ic1.x * d.z)
		+ ic1.y * d.z * d.z;
	if (q >= gaussGrid.cutoffQ) {
		return 0.0;
	}
	return (exp(- 0.5 * q) - gaussGrid.kernelShift) * gaussGrid.kernelNorm;
}

fn fieldAt(pos: vec3<f32>) -> vec4<f32> {
	let cell = gaussCellAt(pos);
	var acc = vec4<f32>(0.0);
	let end = cell.x + cell.y;
	for (var k = cell.x; k < end; k = k + 1u) {
		let i = gaussGridIndices[k];
		let w = gaussKernel(gaussians[i].mean.xyz, gaussians[i].ic0, gaussians[i].ic1, pos);
		if (w > 0.0) {
			acc = acc + gaussians[i].weights * w;
		}
	}
	// the voxel renderer reads 8-bit normalised textures; keep the same range
	return clamp(acc, vec4<f32>(0.0), vec4<f32>(1.0));
}

// Light block 5: gradient of the field in texture space, for the normal of the surface.
// The field meant here is one number per point: for every Gaussian, its class weights
// times classMask (1 for the classes that count, 0 for the rest), times its kernel,
// summed without the clamp of fieldAt. The kernel is (exp(-q / 2) - shift) * norm with
// q = d . (IC * d), so its gradient is -exp(-q / 2) * norm * (IC * d).
struct FieldGrad {
	// gradient of the summed field
	grad: vec3<f32>,
	// step 4: IC * d of the one Gaussian that adds most to the field at this point (its weight
	// times its kernel). It points out of that Gaussian alone: the normal of "its own" surface.
	// Zero if no Gaussian reaches the point.
	atom: vec3<f32>,
}

fn fieldGradAt(pos: vec3<f32>, classMask: vec4<f32>) -> FieldGrad {
	let cell = gaussCellAt(pos);
	var grad = vec3<f32>(0.0);
	var best = 0.0;
	var atom = vec3<f32>(0.0);
	let end = cell.x + cell.y;
	for (var k = cell.x; k < end; k = k + 1u) {
		let i = gaussGridIndices[k];
		let d = pos - gaussians[i].mean.xyz;
		let ic0 = gaussians[i].ic0;
		let ic1 = gaussians[i].ic1;
		// IC * d; the inverse covariance is symmetric: (xx xy xz) (xy yy yz) (xz yz zz)
		let icd = vec3<f32>(
			ic0.x * d.x + ic0.y * d.y + ic0.z * d.z,
			ic0.y * d.x + ic0.w * d.y + ic1.x * d.z,
			ic0.z * d.x + ic1.x * d.y + ic1.y * d.z);
		let q = dot(d, icd);
		// the same cut as gaussKernel: beyond it the Gaussian adds nothing
		if (q < gaussGrid.cutoffQ) {
			let w = dot(gaussians[i].weights, classMask);
			let e = exp(- 0.5 * q);
			grad = grad - (w * e * gaussGrid.kernelNorm) * icd;
			// step 4: what this Gaussian adds to the field here; keep the largest
			let share = w * (e - gaussGrid.kernelShift) * gaussGrid.kernelNorm;
			if (share > best) {
				best = share;
				atom = icd;
			}
		}
	}
	var result: FieldGrad;
	result.grad = grad;
	result.atom = atom;
	return result;
}

struct FieldSample {
	// channel values, clamped like fieldAt
	value: vec4<f32>,
	// sum of the kernels alone
	kernelSum: f32,
}

// Field and kernel sum in one walk over the cell.
fn fieldSampleAt(pos: vec3<f32>) -> FieldSample {
	let cell = gaussCellAt(pos);
	var acc = vec4<f32>(0.0);
	var total = 0.0;
	let end = cell.x + cell.y;
	for (var k = cell.x; k < end; k = k + 1u) {
		let i = gaussGridIndices[k];
		let w = gaussKernel(gaussians[i].mean.xyz, gaussians[i].ic0, gaussians[i].ic1, pos);
		if (w > 0.0) {
			acc = acc + gaussians[i].weights * w;
			total = total + w;
		}
	}
	var result: FieldSample;
	result.value = clamp(acc, vec4<f32>(0.0), vec4<f32>(1.0));
	result.kernelSum = total;
	return result;
}

// Sum of the kernels alone, the normaliser of per-Gaussian quantities.
fn kernelSumAt(pos: vec3<f32>) -> f32 {
	let cell = gaussCellAt(pos);
	var acc = 0.0;
	let end = cell.x + cell.y;
	for (var k = cell.x; k < end; k = k + 1u) {
		let i = gaussGridIndices[k];
		acc = acc + gaussKernel(gaussians[i].mean.xyz, gaussians[i].ic0, gaussians[i].ic1, pos);
	}
	return acc;
}
