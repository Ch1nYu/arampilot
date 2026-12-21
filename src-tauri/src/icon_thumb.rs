//! Small copies of the champion portraits for the cells that show them at 22–34 px.
//!
//! The webview decodes an image at its own size, not at the size it is drawn, so a
//! 128×128 portrait costs 64 KB of decoded pixels even inside a 24 px cell. The hero
//! board alone shows every champion, so the small cells load a 56×56 copy instead
//! (enough for a 28 px cell at 200 % scaling); big art (flash card, VS cards,
//! the overview portrait) keeps the full icon.

use std::io::Cursor;

/// Edge of a thumbnail in pixels.
pub const THUMB_SIZE: u32 = 56;

/// Decodes a PNG into 8-bit RGBA, whatever its color type and bit depth.
fn decode_rgba(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    let (w, h) = (info.width, info.height);
    let pixels = w as usize * h as usize;
    let data = &buf[..info.buffer_size()];
    let rgba = match info.color_type {
        png::ColorType::Rgba => data.to_vec(),
        png::ColorType::Rgb => data.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        png::ColorType::Grayscale => data.iter().flat_map(|&g| [g, g, g, 255]).collect(),
        png::ColorType::GrayscaleAlpha => data.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        // normalize_to_color8 expands palettes, so this never comes back.
        png::ColorType::Indexed => return None,
    };
    (rgba.len() == pixels * 4).then_some((w, h, rgba))
}

/// Area-average resample of RGBA pixels to `dw`×`dh`. Colors are averaged premultiplied
/// by alpha, so a transparent edge does not darken the pixels next to it.
fn resample(sw: u32, sh: u32, src: &[u8], dw: u32, dh: u32) -> Vec<u8> {
    // For each output column (row), the source columns (rows) it covers and how much of each.
    let spans = |s: u32, d: u32| -> Vec<Vec<(usize, f32)>> {
        let scale = s as f32 / d as f32;
        (0..d)
            .map(|i| {
                let (from, to) = (i as f32 * scale, (i + 1) as f32 * scale);
                let mut cover = Vec::new();
                let mut x = from.floor() as usize;
                while (x as f32) < to && x < s as usize {
                    let w = (to.min(x as f32 + 1.0) - from.max(x as f32)).max(0.0);
                    if w > 0.0 {
                        cover.push((x, w));
                    }
                    x += 1;
                }
                cover
            })
            .collect()
    };
    let (cols, rows) = (spans(sw, dw), spans(sh, dh));
    let mut out = Vec::with_capacity(dw as usize * dh as usize * 4);
    for row in &rows {
        for col in &cols {
            let mut acc = [0f32; 4];
            let mut area = 0f32;
            for &(y, wy) in row {
                for &(x, wx) in col {
                    let w = wx * wy;
                    let p = &src[(y * sw as usize + x) * 4..][..4];
                    let a = p[3] as f32 / 255.0;
                    acc[0] += p[0] as f32 * a * w;
                    acc[1] += p[1] as f32 * a * w;
                    acc[2] += p[2] as f32 * a * w;
                    acc[3] += a * w;
                    area += w;
                }
            }
            let alpha = if area > 0.0 { acc[3] / area } else { 0.0 };
            let color = |c: f32| if acc[3] > 0.0 { (c / acc[3]).round().clamp(0.0, 255.0) as u8 } else { 0 };
            out.extend_from_slice(&[color(acc[0]), color(acc[1]), color(acc[2]), (alpha * 255.0).round() as u8]);
        }
    }
    out
}

fn encode_rgba(w: u32, h: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, w, h);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(rgba).ok()?;
        writer.finish().ok()?;
    }
    Some(out)
}

/// A `size`-pixel-wide copy of a PNG, keeping its aspect ratio. An image that is
/// already that small comes back unchanged; bytes that are not a readable PNG give `None`.
pub fn downscale_png(bytes: &[u8], size: u32) -> Option<Vec<u8>> {
    let (w, h, rgba) = decode_rgba(bytes)?;
    if w <= size && h <= size {
        return Some(bytes.to_vec());
    }
    let (dw, dh) = if w >= h {
        (size, ((h as f32 * size as f32 / w as f32).round() as u32).max(1))
    } else {
        (((w as f32 * size as f32 / h as f32).round() as u32).max(1), size)
    };
    encode_rgba(dw, dh, &resample(w, h, &rgba, dw, dh))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_of(w: u32, h: u32, color: png::ColorType, pixel: impl Fn(u32, u32) -> Vec<u8>) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, w, h);
            encoder.set_color(color);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            let mut data = Vec::new();
            for y in 0..h {
                for x in 0..w {
                    data.extend(pixel(x, y));
                }
            }
            writer.write_image_data(&data).unwrap();
        }
        out
    }

    #[test]
    fn test_downscale_png_makes_a_56px_rgba_copy_of_a_portrait() {
        let src = png_of(128, 128, png::ColorType::Rgb, |_, _| vec![200, 100, 50]);
        let thumb = downscale_png(&src, THUMB_SIZE).unwrap();
        let (w, h, rgba) = decode_rgba(&thumb).unwrap();
        assert_eq!((w, h), (56, 56));
        // A flat color stays exactly that color, fully opaque.
        assert!(rgba.chunks_exact(4).all(|p| p == [200, 100, 50, 255]));
        assert!(thumb.len() < src.len() * 4, "the copy is a normal compressed PNG");
    }

    #[test]
    fn test_downscale_png_averages_the_covered_area() {
        // Left half black, right half white: the middle column mixes, the edges do not.
        let src = png_of(120, 120, png::ColorType::Rgba, |x, _| {
            let v = if x < 60 { 0 } else { 255 };
            vec![v, v, v, 255]
        });
        let (w, _, rgba) = decode_rgba(&downscale_png(&src, 56).unwrap()).unwrap();
        let at = |x: usize| rgba[x * 4];
        assert_eq!(w, 56);
        assert_eq!(at(0), 0);
        assert_eq!(at(55), 255);
        assert!(at(27) < at(28), "the boundary falls between the two middle columns");
    }

    #[test]
    fn test_downscale_png_keeps_transparent_edges_from_darkening_colors() {
        // Every other column is fully transparent black; the opaque ones are red.
        let src = png_of(112, 112, png::ColorType::Rgba, |x, _| if x % 2 == 0 { vec![255, 0, 0, 255] } else { vec![0, 0, 0, 0] });
        let (_, _, rgba) = decode_rgba(&downscale_png(&src, 56).unwrap()).unwrap();
        for p in rgba.chunks_exact(4) {
            assert_eq!(&p[..3], &[255, 0, 0], "color stays red, not half-dark");
            assert!((126..=129).contains(&p[3]), "half covered, so about half opaque: {}", p[3]);
        }
    }

    #[test]
    fn test_downscale_png_keeps_the_aspect_ratio_and_small_images() {
        let wide = png_of(128, 64, png::ColorType::Rgb, |_, _| vec![1, 2, 3]);
        let (w, h, _) = decode_rgba(&downscale_png(&wide, 56).unwrap()).unwrap();
        assert_eq!((w, h), (56, 28));
        let small = png_of(40, 40, png::ColorType::Grayscale, |_, _| vec![9]);
        assert_eq!(downscale_png(&small, 56).unwrap(), small);
    }

    #[test]
    fn test_downscale_png_rejects_bytes_that_are_not_a_png() {
        assert_eq!(downscale_png(b"not a png", 56), None);
        assert_eq!(downscale_png(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A], 56), None);
    }
}
