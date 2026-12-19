#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

/// A per-pixel offset of about one step of 8-bit color, so a soft light over a wide area never bands (the desktop paints
/// its Aura with Skia's dither for the same reason). `color` is premultiplied, so the offset scales with its coverage.
[[ stitchable ]] half4 auxDither(float2 position, half4 color) {
    float noise = fract(sin(dot(position, float2(12.9898, 78.233))) * 43758.5453) - 0.5;
    half3 dithered = clamp(color.rgb + half(noise * 2.0 / 255.0) * color.a, half3(0.0h), half3(color.a));
    return half4(dithered, color.a);
}

/// One broad glow centered below the screen, with an eased falloff in every direction.
[[ stitchable ]] half4 onboardingGlow(float2 position, float4 bounds, half4 ground, half4 light) {
    float2 size = max(bounds.zw, float2(1.0));
    float2 point = position - bounds.xy;
    float2 uv = point / size;
    float2 offset = (uv - float2(0.5, 1.08)) / float2(0.75, 0.55);
    float glow = 0.60 * exp2(-3.0 * dot(offset, offset));

    // Point-sized grain survives screenshot scaling, which averages away device-pixel dithering.
    uint2 cell = uint2(floor(point));
    uint noise = (cell.x * 0x1f123bb5u) ^ (cell.y * 0x5f356495u);
    noise = (noise ^ (noise >> 16)) * 0x45d9f3bu;
    noise ^= noise >> 16;
    float grain = (float(noise & 0xffffu) - float(noise >> 16)) / 65535.0;
    float amplitude = mix(1.5, 3.5, smoothstep(0.015, 0.15, glow));
    float4 color = mix(float4(ground), float4(light), glow);
    color.rgb = clamp(color.rgb + grain * (amplitude / 255.0), float3(0.0), float3(1.0));
    return half4(color);
}
