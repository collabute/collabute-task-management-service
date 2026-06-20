import { resolveTranscriptCitation } from './resolve-transcript-citation';

describe('resolveTranscriptCitation', () => {
  const segments = [
    {
      id: 'segment-1',
      text: "Let's ship the release by Friday.",
      startTime: 120,
      endTime: 128,
    },
    {
      id: 'segment-2',
      text: "I'll send the recap after the call.",
      startTime: 300,
      endTime: 306,
    },
  ];

  it('matches a source quote to the best segment', () => {
    expect(
      resolveTranscriptCitation({
        quote: 'ship the release by Friday',
        segments,
      }),
    ).toEqual({
      sourceSegmentId: 'segment-1',
      sourceStartTime: 120,
      sourceEndTime: 128,
      highlightText: 'ship the release by Friday',
    });
  });

  it('falls back to timestamp context when quote matching is weak', () => {
    expect(
      resolveTranscriptCitation({
        quote: 'recap after the call',
        timestampSeconds: 301,
        segments,
      }),
    ).toEqual({
      sourceSegmentId: 'segment-2',
      sourceStartTime: 300,
      sourceEndTime: 306,
      highlightText: 'recap after the call',
    });
  });
});
