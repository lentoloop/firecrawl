import { parse, type Expression } from 'acorn';
import type { BrowserAction } from './actions';

const supported =
  'Supported calls: page.goto, page.click, page.fill, page.type, page.press, ' +
  'page.keyboard.press, page.waitForSelector, page.waitForTimeout, ' +
  'page.evaluate, page.content, page.title, page.url, page.screenshot. ' +
  'Use standalone calls with literal arguments and optional await.';

function unsupported(): never {
  throw new Error(supported);
}

function methodName(callee: Expression): string {
  if (
    callee.type !== 'MemberExpression' ||
    callee.computed ||
    callee.optional ||
    callee.property.type !== 'Identifier'
  )
    return unsupported();
  const target = callee.object;
  const name = callee.property.name;
  if (target.type === 'Identifier' && target.name === 'page') return name;
  if (
    name === 'press' &&
    target.type === 'MemberExpression' &&
    methodName(target) === 'keyboard'
  )
    return 'keyboard.press';
  return unsupported();
}

export function parseInteract(code: string): BrowserAction[] {
  let program;
  try {
    program = parse(code, {
      ecmaVersion: 'latest',
      allowAwaitOutsideFunction: true,
    });
  } catch {
    return unsupported();
  }
  return translatePlan(
    program.body.map(statement => {
      if (statement.type !== 'ExpressionStatement') return unsupported();
      const expr = statement.expression;
      const call = expr.type === 'AwaitExpression' ? expr.argument : expr;
      if (
        call.type !== 'CallExpression' ||
        call.optional ||
        call.callee.type === 'Super'
      )
        return unsupported();
      const method = methodName(call.callee);
      const args = call.arguments.map(arg => {
        if (arg.type === 'Literal') return arg.value;
        if (
          method === 'evaluate' &&
          arg.type === 'ArrowFunctionExpression' &&
          arg.params.length === 0
        ) {
          // Only this source slice is sent to Chromium. Never run it in Node.
          return `(${code.slice(arg.start, arg.end)})()`;
        }
        return unsupported();
      });
      return { method, args };
    }),
  );
}

// Both entry points validate the complete plan before touching the page.
export function translatePlan(plan: unknown): BrowserAction[] {
  if (!Array.isArray(plan) || !plan.length || plan.length > 50)
    return unsupported();
  return plan.map(({ method, args }): BrowserAction => {
    if (!Array.isArray(args)) return unsupported();
    const [first, second] = args;
    if (args.length === 0) {
      switch (method) {
        case 'content':
          return { type: 'scrape' };
        case 'title':
          return { type: 'executeJavascript', script: 'document.title' };
        case 'url':
          return { type: 'executeJavascript', script: 'location.href' };
        case 'screenshot':
          return { type: 'screenshot' };
      }
    }
    if (
      args.length === 1 &&
      method === 'waitForTimeout' &&
      Number.isInteger(first) &&
      first >= 0 &&
      first <= 300_000
    ) {
      return { type: 'wait', milliseconds: first };
    }
    if (typeof first !== 'string') return unsupported();
    if (args.length === 1) {
      switch (method) {
        case 'goto':
          return { type: 'goto', url: first };
        case 'click':
          return { type: 'click', selector: first };
        case 'keyboard.press':
          return { type: 'press', key: first };
        case 'waitForSelector':
          return { type: 'wait', selector: first };
        case 'evaluate':
          return { type: 'executeJavascript', script: first };
      }
    }
    if (args.length === 2 && typeof second === 'string') {
      switch (method) {
        case 'fill':
        case 'type':
          return {
            type: 'write',
            selector: first,
            text: second,
            fill: method === 'fill',
          };
        case 'press':
          return { type: 'press', selector: first, key: second };
      }
    }
    return unsupported();
  });
}
