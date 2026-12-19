# Generate editable SVG source

Use `creative_generate_svg` to turn a short list of rectangles and circles into SVG text. The example below draws a teal rectangle with a gold circle on top. You get the source back in the response, not a saved file or a rendered preview.

## Availability and access

This guide describes the proposed tool. Once it ships, use a build that includes `creative_generate_svg` and a tool surface that exposes it. No curated preset is guaranteed to list it directly. On the adaptive surface, you can inspect the name with `tool_manifest` and, if it reports gateway availability, pass the same arguments through `call_runtime_tool`. Direct and gateway calls use the ordinary read authorization and policy checks; neither needs write access.

## Example

Pass these arguments, in drawing order:

```json
{
  "width": 24,
  "height": 16,
  "shapes": [
    { "kind": "rect", "x": 0, "y": 0, "width": 24, "height": 16, "fill": "#167D82" },
    { "kind": "circle", "cx": 12, "cy": 8, "r": 5, "fill": "#FFC857" }
  ]
}
```

The result data contains `width: 24`, `height: 16`, `shapeCount: 2`, and the following `svg` string (including a final newline):

```xml
<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16" viewBox="0 0 24 16">
  <rect x="0" y="0" width="24" height="16" fill="#167d82"/>
  <circle cx="12" cy="8" r="5" fill="#ffc857"/>
</svg>
```

For the same geometry, fills and drawing order, the source is identical. To change which shape appears on top, move it to the end of the array.

## Input and output limits

- Both canvas dimensions must be integers from 1 through 4096. Supply 1 through 32 shapes.
- Use nonnegative integer coordinates. Rectangle width and height and circle radius must be positive integers. Each shape must fit entirely inside the canvas; touching an edge is fine.
- Supply one fill per shape as `#` plus exactly six ASCII hex digits. The output uses lowercase hex. Extra fields, arbitrary SVG markup, CSS, paths and URLs are not accepted.
- A valid scene returns at most 4 KiB of ASCII SVG source. An invalid scene returns an error, never a partial drawing.

The generator does not read a workspace file, save an SVG, register an artifact, render an image or publish anything. Any later save or render is a separate operation with its own authorization. Ordinary tool audit logging still applies.
