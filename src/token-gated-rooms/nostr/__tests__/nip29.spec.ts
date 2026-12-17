import {
  createGroup,
  deleteGroup,
  editMetadata,
  type EditMetadataOptions,
  firstHTag,
  matchesRoomMetadata,
  NIP29_KIND,
  putUser,
  removeUser,
  setRoles,
} from '../nip29';

const GID = 'ct_MixedCaseGroupId123';

describe('nip29 builders', () => {
  describe('createGroup (9007)', () => {
    it('emits kind 9007 with only the h tag (group id first, verbatim)', () => {
      const t = createGroup(GID);
      expect(t.kind).toBe(NIP29_KIND.CREATE_GROUP);
      expect(t.kind).toBe(9007);
      expect(t.tags).toEqual([['h', GID]]);
      expect(t.content).toBe('');
    });

    it('carries the room metadata the relay applies at creation', () => {
      expect(
        createGroup(GID, { name: '$FOO', about: 'a foo room', isPrivate: true })
          .tags,
      ).toEqual([
        ['h', GID],
        ['name', '$FOO'],
        ['about', 'a foo room'],
        ['private'],
        ['closed'],
      ]);
      expect(createGroup(GID, { name: '$FOO' }).tags).toEqual([
        ['h', GID],
        ['name', '$FOO'],
        ['public'],
        ['closed'],
      ]);
    });
  });

  describe('editMetadata (9002)', () => {
    it('public room: h first, name/about, public, closed', () => {
      const t = editMetadata(GID, {
        name: '$FOO',
        about: 'a foo room',
        isPrivate: false,
      });
      expect(t.kind).toBe(9002);
      expect(t.tags).toEqual([
        ['h', GID],
        ['name', '$FOO'],
        ['about', 'a foo room'],
        ['public'],
        ['closed'],
      ]);
    });

    it('private room: emits ["private"] instead of ["public"], always closed', () => {
      const t = editMetadata(GID, {
        name: '$FOO',
        about: 'a foo room',
        isPrivate: true,
      });
      expect(t.tags).toContainEqual(['private']);
      expect(t.tags).not.toContainEqual(['public']);
      expect(t.tags).toContainEqual(['closed']);
      // h tag is always first.
      expect(t.tags[0]).toEqual(['h', GID]);
    });

    it('defaults to public + closed and omits name/about when absent', () => {
      const t = editMetadata(GID);
      expect(t.tags).toEqual([['h', GID], ['public'], ['closed']]);
    });

    it('never emits a previous tag', () => {
      const t = editMetadata(GID, { name: 'x', about: 'y', isPrivate: true });
      expect(t.tags.some((tag) => tag[0] === 'previous')).toBe(false);
    });
  });

  describe('putUser (9000)', () => {
    const PK = 'a'.repeat(64);

    it('plain member add: ["p", pubkey] (no role element)', () => {
      const t = putUser(GID, PK);
      expect(t.kind).toBe(9000);
      expect(t.tags).toEqual([
        ['h', GID],
        ['p', PK],
      ]);
    });

    it('add with role: ["p", pubkey, role]', () => {
      const t = putUser(GID, PK, 'admin');
      expect(t.tags).toEqual([
        ['h', GID],
        ['p', PK, 'admin'],
      ]);
    });
  });

  describe('removeUser (9001)', () => {
    const PK = 'b'.repeat(64);
    it('emits kind 9001 with h first then p', () => {
      const t = removeUser(GID, PK);
      expect(t.kind).toBe(9001);
      expect(t.tags).toEqual([
        ['h', GID],
        ['p', PK],
      ]);
    });
  });

  describe('setRoles (9006)', () => {
    const PK = 'c'.repeat(64);
    it('emits kind 9006 with p tag carrying pubkey then roles', () => {
      const t = setRoles(GID, PK, ['admin', 'moderator']);
      expect(t.kind).toBe(9006);
      expect(t.tags).toEqual([
        ['h', GID],
        ['p', PK, 'admin', 'moderator'],
      ]);
    });
  });

  describe('deleteGroup (9008)', () => {
    it('emits kind 9008 with only the h tag', () => {
      const t = deleteGroup(GID);
      expect(t.kind).toBe(9008);
      expect(t.tags).toEqual([['h', GID]]);
    });
  });

  it('no builder emits a previous tag', () => {
    const PK = 'd'.repeat(64);
    const templates = [
      createGroup(GID),
      editMetadata(GID, { name: 'n', about: 'a', isPrivate: false }),
      putUser(GID, PK),
      putUser(GID, PK, 'admin'),
      removeUser(GID, PK),
      setRoles(GID, PK, ['admin']),
      deleteGroup(GID),
    ];
    for (const t of templates) {
      expect(t.tags.some((tag) => tag[0] === 'previous')).toBe(false);
      expect(t.tags[0][0]).toBe('h'); // h-tag always first
    }
  });
});

describe('firstHTag', () => {
  it('returns the first h-tag value', () => {
    expect(firstHTag({ tags: [['h', GID]] })).toBe(GID);
  });
  it('first h-tag wins when multiple', () => {
    expect(
      firstHTag({
        tags: [
          ['h', 'ct_a'],
          ['h', 'ct_b'],
        ],
      }),
    ).toBe('ct_a');
  });
  it('ignores non-h tags before the h-tag, a d tag included', () => {
    expect(
      firstHTag({
        tags: [
          ['d', 'ct_d'],
          ['e', 'x'],
          ['h', GID],
        ],
      }),
    ).toBe(GID);
  });
  it('undefined when no h-tag', () => {
    expect(firstHTag({ tags: [['e', 'x']] })).toBeUndefined();
    expect(firstHTag({ tags: [] })).toBeUndefined();
    expect(firstHTag({})).toBeUndefined();
  });
  it('an empty first h-tag decides, like the relay: no later h is used', () => {
    expect(firstHTag({ tags: [['h', '']] })).toBeUndefined();
    expect(firstHTag({ tags: [['h'], ['h', GID]] })).toBeUndefined();
    expect(
      firstHTag({
        tags: [
          ['h', ''],
          ['h', GID],
        ],
      }),
    ).toBeUndefined();
  });
});

describe('matchesRoomMetadata', () => {
  const desired = { name: '$FOO', about: 'about', isPrivate: true };
  const served = (...flags: string[][]) => [
    ['d', GID],
    ['name', '$FOO'],
    ['about', 'about'],
    ...flags,
  ];

  const unknown = { ...desired, isPrivate: null };
  const cases: Array<
    [string, string[][] | null, EditMetadataOptions, boolean]
  > = [
    ['accepts matching tags', served(['private'], ['closed']), desired, true],
    [
      'accepts either visibility when unknown',
      served(['public'], ['closed']),
      unknown,
      true,
    ],
    ['rejects no tags', null, desired, false],
    [
      'rejects the other visibility',
      served(['public'], ['closed']),
      desired,
      false,
    ],
    ['rejects no visibility', served(['closed']), unknown, false],
    [
      'rejects both visibilities',
      served(['private'], ['public'], ['closed']),
      unknown,
      false,
    ],
    ['rejects a room that is not closed', served(['private']), desired, false],
    [
      'rejects open next to closed',
      served(['private'], ['closed'], ['open']),
      desired,
      false,
    ],
    [
      'rejects another name',
      served(['private'], ['closed']),
      { ...desired, name: '$BAR' },
      false,
    ],
    [
      'rejects another about',
      served(['private'], ['closed']),
      { ...desired, about: 'x' },
      false,
    ],
  ];
  it.each(cases)('%s', (_label, tags, wanted, expected) => {
    expect(matchesRoomMetadata(tags, wanted)).toBe(expected);
  });
});
