/**
 * 极简测试报告器：通过时仅输出进度点与汇总行，失败时展开失败详情与错误栈。
 */
export default async function* compactReporter(source) {
  const failures = [];
  let passed = 0;
  let skipped = 0;
  let todo = 0;
  let durationMs = 0;

  for await (const event of source) {
    if (event.type === 'test:pass') {
      if (event.data.details?.type === 'suite') continue;
      if (event.data.skip) {
        skipped++;
        yield 's';
      } else if (event.data.todo) {
        todo++;
        yield 't';
      } else {
        passed++;
        yield '.';
      }
    } else if (event.type === 'test:fail') {
      if (event.data.details?.type === 'suite') continue;
      failures.push(event.data);
      yield 'F';
    } else if (event.type === 'test:summary' && !event.data.file) {
      durationMs = event.data.duration_ms || 0;
    }
  }

  yield '\n';

  if (failures.length > 0) {
    yield '\n';
    for (const item of failures) {
      const loc = item.file ? `  ${item.file}:${item.line ?? 0}` : '';
      yield `FAIL ${item.name}${loc}\n`;
      const err = item.details?.error;
      const cause = err?.cause || err;
      if (cause?.stack) {
        yield `${cause.stack}\n\n`;
      } else if (cause?.message) {
        yield `${cause.message}\n\n`;
      }
    }
  }

  const parts = [];
  if (failures.length > 0) parts.push(`${failures.length} failed`);
  parts.push(`${passed} passed`);
  if (skipped > 0) parts.push(`${skipped} skipped`);
  if (todo > 0) parts.push(`${todo} todo`);
  const sec = (durationMs / 1000).toFixed(2);
  yield `${parts.join(', ')} in ${sec}s\n`;
}
