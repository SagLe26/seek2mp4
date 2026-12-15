/**
 * Default constant QP per encoder.
 *
 * NVENC: 11. On an RTX 3060 Laptop (driver 610.74) NVENC encodes much faster at QP <= 12 than
 * at QP 13-14 while staying 99% busy in both cases (dom-motion 689 -> 858 fps, motion-reel
 * +8.6%, --nvof fast +9.5%), and QP 11 also has higher PSNR than QP 14. Files are 27-51% larger.
 * See docs/PERFORMANCE-RESEARCH.md (round 15).
 *
 * QSV/AMF: 14. The NVENC QP cliff has not been measured on those encoders.
 */
export const DEFAULT_NVENC_QP = 11;
export const DEFAULT_QP = 14;

export function defaultQpFor(encoder: string): number {
  return encoder === 'nvenc' ? DEFAULT_NVENC_QP : DEFAULT_QP;
}
