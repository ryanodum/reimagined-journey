/** Preserve the tenant's accent while keeping text legible on custom-colored buttons. */
export function brandColor(value?: string | null) {
  if (!value || !/^#[\da-f]{6}$/i.test(value)) return {};
  const channels = [1, 3, 5].map((i) => {
    const channel = parseInt(value.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return { '--fw-brand': value, '--tenant-on-brand': luminance > 0.179 ? '#000' : '#fff' };
}
