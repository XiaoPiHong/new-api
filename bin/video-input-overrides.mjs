// Transform a sanitized JSON array of enabled channel rows (id, type, models,
// model_mapping, param_override). Do not export credentials or channel URLs.
// Default output is the NEWAPI_CHANNEL_COMPAT_FIXTURE used by relay tests.
// --sql prints guarded UPDATEs for the same rows; re-read after applying.
// --kie and --klong print individual channel settings for the New API editor.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const grok = 'kie-grok-imagine-video-1-5-preview-fee'
const mini = 'kie-bytedance/seedance-2-mini-fee'
const happy = 'kie-happywan/video-fee'
const seedance = 'klong-seedance2.0-fee'

const match = (path, value, mode = 'full') => ({ path, mode, value })
const model = value => match('original_model', value)
const mode = value => match('video_input_mode', value)
const hasImages = match('images.#', 0, 'gt')
const referenceList = { ...mode('images'), pass_missing_key: true }
const op = (action, ...conditions) => ({ ...action, conditions, logic: 'AND' })
const set = (path, value, ...conditions) => op({ mode: 'set', path, value }, ...conditions)
const remove = (path, ...conditions) => op({ mode: 'delete', path }, ...conditions)
const copy = (from, to, ...conditions) => op({ mode: 'copy', from, to }, ...conditions)
const reject = (message, ...conditions) => op({
  mode: 'return_error', value: { status_code: 400, code: 'invalid_request', message }
}, ...conditions)
const maxImages = (id, n) => reject('Too many video input images.', model(id), match('images.#', n, 'gt'))
const low = match('resolution', '(?i)^480p$', 'regex')

// Kie builds its envelope after overrides. Only route the ordered array to
// the requested wire field. Duration and provider switches stay on the channel.
const kie = {
  type: 62,
  previous: '71ab57c5b35c10a1bbf5e30c25f4e0980a5bbf7bfd60eed64e05e290b32c157e',
  mapping: {
    [grok]: 'grok-imagine-video-1-5-preview',
    [mini]: 'bytedance/seedance-2-mini',
    [happy]: 'happywan/video'
  },
  operations: [
    remove('original_model'),
    remove('input', hasImages),
    reject('This model requires image URLs.', model(grok), { ...mode('images'), invert: true }),
    set('video_input_mode', 'images', model(grok), hasImages),
    set('duration', 5, model(grok)),
    maxImages(mini, 9),
    set('video_input_mode', 'references', model(mini), hasImages, referenceList),
    set('input.generate_audio', true, model(mini)),
    set('input.duration', 4, model(mini)),
    set('input.web_search', false, model(mini)),
    set('input.nsfw_checker', true, model(mini)),
    maxImages(happy, 50),
    remove('input', model(happy)),
    set('video_input_mode', 'references', model(happy), hasImages, referenceList),
    set('input.duration', 2, model(happy)),
    set('input.resolution', '720P', model(happy)),
    set('input.resolution', '480P', model(happy), low),
    set('input.audio', false, model(happy)),
    set('input.nsfw_checker', true, model(happy)),
    ...['image', 'image_urls', 'imageUrls', 'reference_images', 'input_reference']
      .map(path => remove(path, model(happy)))
  ]
}

// The OpenAI-compatible channel rewrites the completed JSON body. Explicit
// frame fields and a reference list are mutually exclusive on its wire API.
const first = match('video_input_mode', '^(first|first_last)$', 'regex')
const list = { ...match('video_input_mode', '^(images|references)$', 'regex'), pass_missing_key: true }
const klong = {
  type: 55,
  previous: '9053fd5ded3714575a70ebb96379770019b301d48ced209dc4011694c291d202',
  mapping: { [seedance]: 'seedance2.0' },
  operations: [
    remove('original_model'),
    maxImages(seedance, 9),
    set('seconds', 4, model(seedance)),
    set('resolution', '720p', model(seedance), { ...low, invert: true, pass_missing_key: true }),
    set('resolution', '480p', model(seedance), low),
    ...['first_frame', 'last_frame', 'references', 'reference_images']
      .map(path => remove(path, model(seedance), hasImages)),
    copy('images.0', 'first_frame', model(seedance), first),
    copy('images.1', 'last_frame', model(seedance), mode('first_last')),
    set('aspect_ratio', 'Auto', model(seedance), first),
    copy('images', 'reference_images', model(seedance), list, hasImages),
    ...['images', 'video_input_mode', 'fps', 'n', 'duration', 'size', 'response_format']
      .map(path => remove(path, model(seedance)))
  ]
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  }
  return value
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

const option = process.argv[2]
if (option === '--kie' || option === '--klong') {
  const { operations } = option === '--kie' ? kie : klong
  console.log(JSON.stringify({ operations }, null, 2))
  process.exit(0)
}
if (option && option !== '--sql') throw Error('Expected --kie, --klong, --sql or no option')
const channels = JSON.parse(readFileSync(0, 'utf8'))
if (!Array.isArray(channels) || channels.length !== 2) throw Error('Expected exactly two video channels')
const updates = []
const rows = [kie, klong].map(({ type, previous, mapping, operations }) => {
  const row = channels.find(c => c.type === type)
  if (!row || !Number.isSafeInteger(row.id) || row.id < 1 ||
      hash(row.models.split(',').sort()) !== hash(Object.keys(mapping).sort()) ||
      hash(JSON.parse(row.model_mapping)) !== hash(mapping)) {
    throw Error('Unexpected video channel models or mapping')
  }
  const current = hash(JSON.parse(row.param_override))
  const next = JSON.stringify({ operations })
  if (current !== hash({ operations })) {
    if (current !== previous) throw Error('Unrecognized parameter overrides. Review the channel before updating.')
    // Use exact preconditions so a concurrent change cannot be overwritten.
    const values = [next, row.models, row.model_mapping, row.param_override]
    if (values.some(value => /['\\\0]/.test(value))) throw Error('Unsafe SQL literal in channel export')
    updates.push("UPDATE channels SET param_override='" + next + "' WHERE id=" + row.id +
      " AND status=1 AND type=" + type + " AND models='" + row.models +
      "' AND model_mapping='" + row.model_mapping + "' AND param_override='" + row.param_override + "';")
  }
  return { id: row.id, type, models: row.models, model_mapping: row.model_mapping, param_override: next }
})
if (option === '--sql') {
  if (updates.length) console.log(['BEGIN;', ...updates, 'COMMIT;'].join('\n'))
} else {
  console.log(JSON.stringify(rows))
}
