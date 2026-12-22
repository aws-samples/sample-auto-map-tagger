/**
 * Opt-in tag_mode policy (v22.3.0, docs/design-tag-if-missing.md):
 *   'always' (default) — legacy: overwrite any existing map-migrated value.
 *   'if-missing'       — leave a resource that already carries a non-empty
 *                        map-migrated tag untouched; fail closed on read errors.
 *
 * Existing tags are read via the Resource Groups Tagging API, which is
 * EVENTUALLY CONSISTENT by design: a resource RGTA hasn't indexed yet looks
 * "missing" and is tagged anyway (scenario 'unindexed' documents this accepted
 * trade-off — IaC stays the source of truth and re-asserts its value on the
 * next apply).
 *
 * Executes the REAL handler module with boto3 stubbed (same approach as
 * lambda-tag-drift.test.js).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const handler = path.join(__dirname, '../../src/templates/lambda-handler.py');
const root = path.join(__dirname, '../..');

const driver = String.raw`
import contextlib
import io
import json
import sys
import types

class _FakeClient:
    def __getattr__(self, name):
        def _noop(*a, **k): return {}
        return _noop

# Tag state read by get_resources, and every tag_resources WRITE.
TAG_STATE = {}
WRITES = []
METRICS = []
READ_RAISES = {'code': None}
READ_REGIONS = []

class _FakeTagging:
    def __init__(self, region=None): self.region = region

    def get_resources(self, **kw):
        READ_REGIONS.append(self.region)
        if READ_RAISES['code']:
            from botocore.exceptions import ClientError
            raise ClientError(
                {'Error': {'Code': READ_RAISES['code'], 'Message': 'x'}},
                'GetResources'
            )
        out = []
        for arn in kw.get('ResourceARNList', []):
            if arn in TAG_STATE:
                out.append({
                    'ResourceARN': arn,
                    'Tags': [{'Key': k, 'Value': v} for k, v in TAG_STATE[arn].items()]
                })
        return {'ResourceTagMappingList': out}

    def tag_resources(self, **kw):
        WRITES.append((kw['ResourceARNList'], kw['Tags']))
        return {'FailedResourcesMap': {}}

    def __getattr__(self, name):
        def _noop(*a, **k): return {}
        return _noop

class _FakeCloudWatch:
    def put_metric_data(self, **kw):
        METRICS.extend(kw.get('MetricData', []))
        return {}

    def __getattr__(self, name):
        def _noop(*a, **k): return {}
        return _noop

def _client(service, *a, **k):
    if service == 'resourcegroupstaggingapi':
        return _FakeTagging(k.get('region_name'))
    if service == 'cloudwatch':
        return _FakeCloudWatch()
    return _FakeClient()

fake = types.ModuleType('boto3')
fake.client = _client
fake.session = types.SimpleNamespace(
    Session=lambda **kw: types.SimpleNamespace(region_name='us-east-1')
)
sys.modules['boto3'] = fake

ns = {'__name__': 'handler_under_test'}
exec(open(sys.argv[1]).read(), ns)

ARN_DDB = 'arn:aws:dynamodb:us-east-1:111122223333:table/app-table'
BASE_CONFIG = {
    'mpe_id': 'migTAGMODE1',
    'scope_mode': 'account',
    'scoped_account_ids': ['111122223333'],
    'scoped_vpc_ids': ['NONE'],
    'agreement_start_date': '2025-06-01',
    'agreement_end_date': '2099-12-31',
}
DDB_EVENT = {
    'account': '111122223333',
    'region': 'us-east-1',
    'detail': {
        'eventSource': 'dynamodb.amazonaws.com',
        'eventName': 'CreateTable',
        'eventTime': '2026-07-27T00:00:00Z',
        'recipientAccountId': '111122223333',
        'awsRegion': 'us-east-1',
        'requestParameters': {'tableName': 'app-table'},
        'responseElements': {'tableDescription': {'tableArn': ARN_DDB}},
        'userIdentity': {'arn': 'arn:aws:iam::111122223333:user/tf-deployer'},
    },
}
S3_EVENT = {
    'account': '111122223333',
    'region': 'eu-west-1',
    'detail': {
        'eventSource': 's3.amazonaws.com',
        'eventName': 'CreateBucket',
        'eventTime': '2026-07-27T00:00:00Z',
        'recipientAccountId': '111122223333',
        'awsRegion': 'eu-west-1',
        'requestParameters': {'bucketName': 'tm-bucket'},
        'responseElements': {},
        'userIdentity': {'arn': 'arn:aws:iam::111122223333:user/tf-deployer'},
    },
}

def run(config_overrides, tag_state, read_raises=None, event=DDB_EVENT):
    TAG_STATE.clear()
    WRITES.clear()
    METRICS.clear()
    READ_REGIONS.clear()
    TAG_STATE.update(tag_state)
    READ_RAISES['code'] = read_raises

    config = dict(BASE_CONFIG)
    config.update(config_overrides)
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        result = ns['_process_event'](event, config)

    text = captured.getvalue()
    kept = [m for m in METRICS if m.get('MetricName') == 'ExistingMapTagKept']
    return {
        # _process_event returns (status, error_class)
        'status': result[0] if isinstance(result, tuple) else result,
        'writes': len(WRITES),
        'write_tags': WRITES[0][1] if WRITES else None,
        'kept_metrics': len(kept),
        'kept_dims': kept[0].get('Dimensions', []) if kept else [],
        'logged_kept': 'EXISTING_MAP_TAG_KEPT' in text,
        'logged_found_expected': 'found=migOTHER' in text and 'expected=migTAGMODE1' in text,
        'read_regions': list(READ_REGIONS),
    }

out = {}
different = {ARN_DDB: {'map-migrated': 'migOTHER'}}
if_missing = {'tag_mode': 'if-missing'}

out['default'] = run({}, different)
out['always'] = run({'tag_mode': 'always'}, different)
out['different'] = run(if_missing, different)
out['same'] = run(if_missing, {ARN_DDB: {'map-migrated': 'migTAGMODE1'}})
out['other_tags'] = run(if_missing, {ARN_DDB: {'owner': 'app-team'}})
out['unindexed'] = run(if_missing, {})
out['blank'] = run(if_missing, {ARN_DDB: {'map-migrated': '  '}})
out['case_sensitive'] = run(if_missing, {ARN_DDB: {'Map-Migrated': 'migOTHER'}})

# _retry_throttles really sleeps; make the throttle scenario fast.
original_sleep = ns['time'].sleep
try:
    ns['time'].sleep = lambda s: None
    out['throttled'] = run(if_missing, different, 'ThrottlingException')
finally:
    ns['time'].sleep = original_sleep

out['access_denied'] = run(if_missing, different, 'AccessDeniedException')
out['invalid'] = run({'tag_mode': 'overwrite-all'}, different)
out['s3_region'] = run(if_missing, {'arn:aws:s3:::tm-bucket': {'map-migrated': 'migOTHER'}}, event=S3_EVENT)

READ_REGIONS.clear()
READ_RAISES['code'] = None
with contextlib.redirect_stdout(io.StringIO()):
    ns['_existing_map_tag_value']('arn:aws:iam::111122223333:role/r', 'eu-west-1', 'map-migrated')
out['iam_read_regions'] = list(READ_REGIONS)
out['tag_modes'] = list(ns['_TAG_MODES'])

print(json.dumps(out))
`;

describe('Lambda tag_mode policy', () => {
  let out;

  beforeAll(() => {
    const stdout = execFileSync('python3', ['-c', driver, handler], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000,
    });
    const lines = stdout.trimEnd().split(/\r?\n/);
    out = JSON.parse(lines[lines.length - 1]);
  }, 65_000);

  function expectTagged(result) {
    expect(result.writes).toBe(1);
    expect(result.write_tags).toEqual({ 'map-migrated': 'migTAGMODE1' });
  }

  it('defaults to always and overwrites without any RGTA read — the legacy path is unchanged', () => {
    expectTagged(out.default);
    expect(out.default.kept_metrics).toBe(0);
    expect(out.default.read_regions).toEqual([]);
  });

  it('explicit always also overwrites without reads or conflict metrics', () => {
    expectTagged(out.always);
    expect(out.always.kept_metrics).toBe(0);
    expect(out.always.read_regions).toEqual([]);
  });

  it('if-missing preserves a different existing value, logs it and emits ExistingMapTagKept', () => {
    expect(out.different.status).toBe('ok');
    expect(out.different.writes).toBe(0);
    expect(out.different.write_tags).toBeNull();
    expect(out.different.kept_metrics).toBe(1);
    expect(out.different.kept_dims).toContainEqual({ Name: 'MpeId', Value: 'migTAGMODE1' });
    expect(out.different.logged_kept).toBe(true);
    expect(out.different.logged_found_expected).toBe(true);
  });

  it('if-missing treats an identical existing value as a no-op, not a conflict', () => {
    expect(out.same.status).toBe('ok');
    expect(out.same.writes).toBe(0);
    expect(out.same.kept_metrics).toBe(0);
    expect(out.same.logged_kept).toBe(false);
  });

  it('if-missing still tags a resource whose other tags exist but map-migrated does not', () => {
    expectTagged(out.other_tags);
  });

  it('if-missing tags a resource RGTA has not indexed yet (accepted eventual-consistency trade-off)', () => {
    expectTagged(out.unindexed);
  });

  it('if-missing treats a whitespace-only map-migrated value as missing', () => {
    expectTagged(out.blank);
  });

  it('tag keys are matched case-sensitively — Map-Migrated does not satisfy map-migrated', () => {
    expectTagged(out.case_sensitive);
  });

  it('fails closed on a persistently throttled read: nothing written, retried via SQS (transient)', () => {
    expect(out.throttled.read_regions.length).toBeGreaterThan(0);
    expect(out.throttled.writes).toBe(0);
    expect(out.throttled.status).toBe('transient');
  });

  it('fails closed on an access-denied read: nothing written and never acked as ok', () => {
    expect(out.access_denied.read_regions.length).toBeGreaterThan(0);
    expect(out.access_denied.writes).toBe(0);
    expect(out.access_denied.status).not.toBe('ok');
  });

  it('an invalid tag_mode is a loud config error (transient), with no reads or writes', () => {
    expect(out.invalid.status).toBe('transient');
    expect(out.invalid.writes).toBe(0);
    expect(out.invalid.read_regions).toEqual([]);
  });

  it('reads S3 tags in the event region when the ARN carries no region', () => {
    expect(out.s3_region.read_regions).toContain('eu-west-1');
    expect(out.s3_region.writes).toBe(0);
  });

  it('pins global IAM reads to us-east-1 regardless of the event region', () => {
    expect(out.iam_read_regions.length).toBeGreaterThan(0);
    expect(out.iam_read_regions[out.iam_read_regions.length - 1]).toBe('us-east-1');
  });

  it('reads DynamoDB tags in the ARN region', () => {
    expect(out.different.read_regions).toContain('us-east-1');
  });

  it('exposes exactly the supported modes, default first', () => {
    expect(out.tag_modes).toEqual(['always', 'if-missing']);
  });
});

describe('tag_mode deployment and locale wiring', () => {
  it('declares the TagMode CFN parameter and writes tag_mode into the SSM config', () => {
    const source = fs.readFileSync(path.join(root, 'src/js/deploy/template-main.js'), 'utf8');
    expect(source).toMatch(
      /\bTagMode:\s*[\s\S]*?\bAllowedValues:\s*\[\s*['"]always['"]\s*,\s*['"]if-missing['"]\s*\]/,
    );
    expect(source.split(/\r?\n/).some((line) => line.includes('"tag_mode"'))).toBe(true);
  });

  it('every locale carries the tag-mode UI and review keys', () => {
    const keys = [
      'ui_tag_if_missing',
      'ui_tag_if_missing_hint',
      'rv_tag_mode',
      'rv_tag_mode_always',
      'rv_tag_mode_if_missing',
    ];
    for (const locale of ['en', 'ja', 'ko', 'th', 'vi', 'id', 'zh']) {
      const source = fs.readFileSync(path.join(root, 'src/js/i18n', `${locale}.js`), 'utf8');
      for (const key of keys) {
        expect(source, `${locale}.js must contain ${key}`).toMatch(new RegExp(`\\b${key}\\b`));
      }
    }
  });
});
