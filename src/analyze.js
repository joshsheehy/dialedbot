import { downscaleToJpeg } from './image.js';

/**
 * ROUTING — every logged meal costs exactly ONE claude-haiku-4-5 call.
 *
 *   TEXT        -> one call
 *   RESTAURANT  -> one call (same prompt; the model reaches for the chain's
 *                  published values when it knows the item, and estimates from
 *                  the description when it does not)
 *   PHOTO       -> downscale to 768px, then one vision call. An album of
 *                  several angles is ONE meal and ONE call, not one per photo
 *   EDIT        -> one call, re-estimating an existing row from a correction
 *
 * No path here makes more than one call. /today, /undo and the daily summary
 * never reach this module at all.
 */

/**
 * Free, local classifier for the `source` column — never costs a call.
 * Distinguishes "200g chicken breast" from "chicken bowl from Chipotle" on
 * phrasing alone.
 */
function classifySource(text) {
  return /\b(?:from|at)\s+[A-Za-z]/i.test(text ?? '') ? 'restaurant' : 'text';
}

export function createAnalyzer({ llm, config }) {
  return {
    /**
     * Modes 1 and 2. One paid call, however many meals the message holds.
     */
    async analyzeMessage(message, nowLabel) {
      const entries = await llm.estimateEntries(message, nowLabel); // PAID — exactly one call
      return entries.map((entry) => ({
        ...entry,
        source: classifySource(entry.text || message),
      }));
    },

    /**
     * Mode 3. Takes every photo of one meal — a single shot, or an album of
     * angles — and resolves them in ONE call. More photos cost a few hundred
     * extra image tokens each, not another request.
     */
    async analyzePhotos(imageBuffers, caption, reference) {
      // Resize to the largest edge the model reads at full detail — no further,
      // since anything beyond it is downscaled server-side anyway.
      const jpegs = await Promise.all(
        imageBuffers.map((buffer) => downscaleToJpeg(buffer, config.photoMaxEdge)),
      );
      // PAID — exactly one call, on the stronger photo model.
      const result = await llm.estimateFromImages(jpegs, caption, reference);
      return { ...result, source: 'photo' };
    },

    /**
     * Calibration from a photo of a hand beside a ruler. One paid call, and it
     * writes no food entry.
     */
    async measurePhotos(imageBuffers, hint) {
      const jpegs = await Promise.all(
        imageBuffers.map((buffer) => downscaleToJpeg(buffer, config.photoMaxEdge)),
      );
      return llm.measureFromImages(jpegs, hint); // PAID — exactly one call
    },

    /**
     * /edit. The row keeps its original `source` and timestamp — a correction
     * changes the numbers, not when the meal happened or how it was captured.
     */
    async analyzeCorrection({ originalInput, previousItems, correction }) {
      // PAID — exactly one call.
      return llm.reestimateWithCorrection({ originalInput, previousItems, correction });
    },
  };
}
