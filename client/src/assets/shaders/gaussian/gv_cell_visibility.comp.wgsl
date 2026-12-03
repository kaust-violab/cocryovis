// Task A3: two visibility bits per grid cell, from the field bounds of
// gaussianCellBounds.ts and the current transfer functions. Needs gv_common.wgsl.
//
//   bit 0, "visible":   a ray sample in the cell may pass the test of gv_march.fs.wgsl
//                       (summed class opacity > 0.2 and, with a raw channel, raw > 0.1);
//   bit 1, "not empty": occluderAt() of gv_lighting.wgsl may return more than 0 in the cell.
//
// Both are conservative: 0 means "certainly not anywhere in the cell", 1 means "maybe".
// Sixteen cells per u32, two bits each, cell 16w + k in bits 2k and 2k + 1 of word w.

struct CellGrid {
	dims: vec3<u32>,
	words: u32,
}

@group(1) @binding(0)
var<uniform> cellGrid: CellGrid;

// four 8-bit channel bounds per cell, rounded up (gaussianCellBounds.ts)
@group(1) @binding(1)
var<storage, read> cellBounds: array<u32>;

// per LUT row: largest alpha of the texels 0..i, written by prefixMax()
@group(1) @binding(2)
var<storage, read_write> alphaMax: array<f32>;

@group(1) @binding(3)
var<storage, read_write> cellBits: array<u32>;

// Step 1, one invocation per LUT row (channel): running maximum of the alpha.
// It makes the bound right for any transfer function, rising or not.
@compute @workgroup_size(4)
fn prefixMax(@builtin(global_invocation_id) id: vec3<u32>) {
	let size = textureDimensions(transferFunctionLut);
	let row = id.x;
	if (row >= size.y) {
		return;
	}
	var m = 0.0;
	for (var i = 0u; i < size.x; i = i + 1u) {
		m = max(m, textureLoad(transferFunctionLut, vec2<u32>(i, row), 0).a);
		alphaMax[row * size.x + i] = m;
	}
}

// Largest color_transfer(channel, v).a for any v in [0, bound]. The filtered read
// mixes the two texels around v * width - 0.5, so it reaches texel ceil(bound * width) at most.
fn alphaBound(channel: u32, bound: f32) -> f32 {
	let width = textureDimensions(transferFunctionLut).x;
	let i = min(width - 1u, u32(ceil(clamp(bound, 0.0, 1.0) * f32(width))));
	return alphaMax[channel * width + i];
}

// Step 2, one invocation per word of 16 cells.
@compute @workgroup_size(64)
fn bits(@builtin(global_invocation_id) id: vec3<u32>) {
	let w = id.x;
	if (w >= cellGrid.words) {
		return;
	}
	let total = cellGrid.dims.x * cellGrid.dims.y * cellGrid.dims.z;
	let raw = volumeParameters.rawVolumeChannel;
	let numChannels = volumeParameters.numChannels;

	var word = 0u;
	for (var k = 0u; k < 16u; k = k + 1u) {
		let c = w * 16u + k;
		if (c >= total) {
			break;
		}
		// channel bounds times the channel visibility, as dataRead() does with the field
		let b = unpack4x8unorm(cellBounds[c]);
		var m = vec4<f32>(0.0);
		for (var i = 0; i < 4; i = i + 1) {
			m[i] = b[i] * f32(channelData[i].visible);
		}

		var influence = 0.0; // bound of the summed class opacity (the marcher's test)
		var strongest = 0.0; // bound of the strongest class opacity (occluderAt)
		for (var i: i32 = 0; i < numChannels; i = i + 1) {
			if (i != raw) {
				let a = alphaBound(u32(i), m[i]);
				influence = influence + a;
				strongest = max(strongest, a);
			}
		}

		// the marcher skips a sample with influence <= 0.2 or raw <= 0.1; the small margin
		// covers the rounding of the filtered LUT read
		var visible = influence > 0.2 - 0.002;
		var notEmpty = strongest > 0.0;
		if (raw >= 0) {
			visible = visible && m[raw] > 0.1;
			notEmpty = notEmpty && m[raw] > 0.0;
		}
		word = word | ((select(0u, 1u, visible) | select(0u, 2u, notEmpty)) << (2u * k));
	}
	cellBits[w] = word;
}