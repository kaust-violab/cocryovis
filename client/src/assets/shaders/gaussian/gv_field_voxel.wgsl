// Field module: the four channels come from the packed 3D texture, as in VolumePass.

@group(0) @binding(3)
var volume0: texture_3d<f32>;

fn fieldAt(pos: vec3<f32>) -> vec4<f32> {
	return textureSampleLevel(volume0, s, pos, 0.0);
}

// Light block 5: the voxel field has no gradient yet, so the looks that need a normal
// only work with the Gaussian field. The function must exist for the marcher to compile.
struct FieldGrad {
	grad: vec3<f32>,
	atom: vec3<f32>,
}

fn fieldGradAt(pos: vec3<f32>, classMask: vec4<f32>) -> FieldGrad {
	var result: FieldGrad;
	result.grad = vec3<f32>(0.0);
	result.atom = vec3<f32>(0.0);
	return result;
}

// The voxel field has no visibility bits (task A3): every sample is summed.
fn fieldVisibleAt(pos: vec3<f32>) -> bool {
	return true;
}

fn fieldNotEmptyAt(pos: vec3<f32>) -> bool {
	return true;
}

// The voxel field has no per-primitive lighting cache.
fn cachedLightAt(pos: vec3<f32>) -> vec2<f32> {
	return vec2<f32>(0.0, 0.0);
}
