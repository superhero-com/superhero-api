import { Logger } from '@nestjs/common';
import { PostTypeDetectionService } from './post-type-detection.service';

describe('PostTypeDetectionService', () => {
  const parentOf = (reference: string) => {
    const { isComment, parentPostId } =
      new PostTypeDetectionService().detectPostType({
        raw: {
          arguments: [
            { type: 'string', value: 'reply' },
            { type: 'list', value: [{ type: 'string', value: reference }] },
          ],
        },
      } as any);
    return isComment ? parentPostId : null;
  };

  beforeAll(() => Logger.overrideLogger(false));

  it.each([
    ['comment:1_v3', '1_v3'],
    ['comment:1', '1_v3'],
    ['comment: 1_v3 ', '1_v3'],
    ['comment: 1 ', '1_v3'],
  ])('reads the parent of "%s" as %s', (reference, parent) => {
    expect(parentOf(reference)).toBe(parent);
  });

  it.each(['comment:', 'comment:  ', 'hidden'])(
    'finds no comment in "%s"',
    (reference) => {
      expect(parentOf(reference)).toBeNull();
    },
  );
});
