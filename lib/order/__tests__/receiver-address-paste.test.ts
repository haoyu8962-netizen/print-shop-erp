import { describe, expect, it } from 'vitest';
import type { ClipboardEvent } from 'react';
import {
  applyParsedReceiverFact,
  parseExternalReceiverDisplay,
  parsePastedReceiverAddress,
  parseReceiverAddressInput,
  pastedTextareaValue,
  receiverAddressChange,
  receiverFacts,
  stripProvincePrefix,
  type ReceiverFacts,
} from '../receiver-address-paste';

describe('parseReceiverAddressInput', () => {
  it('combines contact facts, province and a display address from one pasted string', () => {
    const parsed = parseReceiverAddressInput('张三，13800000000，浙江省杭州市西湖区测试路1号 [AB12]');
    expect(parsed).toEqual({
      receiverName: '张三',
      receiverPhone: '13800000000',
      province: '浙江',
      address: '浙江省杭州市西湖区测试路1号',
      platformCode: '[AB12]',
    });
  });

  it('keeps the two underlying parsers reachable for existing callers', () => {
    expect(parsePastedReceiverAddress('李四 13900139000 江西省南昌市测试路2号').province).toBe('江西');
    expect(parseExternalReceiverDisplay('').address).toBe('');
    expect(parseReceiverAddressInput('   ')).toMatchObject({ receiverName: null, receiverPhone: null, province: null, address: '' });
  });

  it.each([
    ['张三，13800000000，北京市朝阳区广东大厦1号', '北京'],
    ['浙江省杭州市西湖区上海路8号', '浙江'],
    ['青海省海南藏族自治州共和县测试路1号', '青海'],
    ['张广东 13800000000 江苏省南京市测试路1号', '江苏'],
    ['广东深圳南山区北京路2号', '广东'],
    ['广西壮族自治区南宁市广东路3号', '广西'],
  ])('takes the billing province from the administrative prefix, not a later place name: %s', (text, province) => {
    expect(parsePastedReceiverAddress(text).province).toBe(province);
  });
});

describe('applyParsedReceiverFact', () => {
  it('lets a paste replace the fact and typing only fill a blank', () => {
    expect(applyParsedReceiverFact('北京', '广东', 'input')).toBe('北京');
    expect(applyParsedReceiverFact('', '广东', 'input')).toBe('广东');
    expect(applyParsedReceiverFact('北京', '广东', 'paste')).toBe('广东');
    expect(applyParsedReceiverFact('北京', null, 'paste')).toBe('北京');
    expect(applyParsedReceiverFact(null, null, 'input')).toBe('');
  });

  it('键入时更新仍等于上次识别结果的内容，保留更正过的内容', () => {
    expect(applyParsedReceiverFact('张先', '张先生', 'input', '张先')).toBe('张先生');
    expect(applyParsedReceiverFact('李更正', '张先生', 'input', '张先')).toBe('李更正');
    expect(applyParsedReceiverFact('张先', null, 'input', '张先')).toBe('张先');
  });
});

describe('receiverAddressChange', () => {
  const BLANK = { receiverName: null, receiverPhone: null, province: null, addressDetail: null };
  const ORIGINAL = '王建国 13800138000 广东省佛山市南海区测试路2号';
  const recognized = receiverFacts(parseReceiverAddressInput(ORIGINAL));

  it('逐字键入完整收件信息后，姓名、电话和省份都取完整内容', () => {
    const typed = '欧阳建国 13800138000 黑龙江省哈尔滨市测试路2号';
    let previous: ReceiverFacts = BLANK;
    const form = { receiverName: '', receiverPhone: '', province: '' };
    for (let length = 1; length <= typed.length; length += 1) {
      const change = receiverAddressChange(typed.slice(0, length), null, previous);
      for (const fact of ['receiverName', 'receiverPhone', 'province'] as const) {
        form[fact] = change.resolve(fact, form[fact]);
      }
      previous = change.recognized;
    }
    expect(form).toEqual({ receiverName: '欧阳建国', receiverPhone: '13800138000', province: '黑龙江' });
  });

  it('键入门牌时保留更正过的姓名、电话和省份', () => {
    const change = receiverAddressChange(ORIGINAL.replace('2号', '3号'), null, recognized);
    expect(change.source).toBe('input');
    expect(change.resolve('receiverName', '李更正')).toBe('李更正');
    expect(change.resolve('receiverPhone', '13800138111')).toBe('13800138111');
    expect(change.resolve('province', '浙江')).toBe('浙江');
    expect(change.resolve('receiverPhone', '')).toBe('13800138000');
  });

  it.each([
    ['门牌', '3号', ORIGINAL.replace('2号', '3号')],
    ['街道', '新测试路8号', '新测试路8号'],
    ['楼栋名称', '恒丰广场', '王建国 13800138000 广东省佛山市南海区恒丰广场'],
    ['带楼栋的地址', '江西省南昌市 恒丰广场 5号', '江西省南昌市 恒丰广场 5号'],
  ])('只粘贴%s时保留更正过的联系人', (_label, pasted, next) => {
    const change = receiverAddressChange(next, pasted, recognized);
    expect(change.source).toBe('paste');
    expect(change.resolve('receiverName', '李更正')).toBe('李更正');
    expect(change.resolve('receiverPhone', '13800138111')).toBe('13800138111');
  });

  it('粘贴内容带有联系人时，用新联系人替换原内容', () => {
    const pasted = '陈新人 13700137000 浙江省杭州市测试路6号';
    const change = receiverAddressChange(pasted, pasted, recognized);
    expect(change.resolve('receiverName', '李更正')).toBe('陈新人');
    expect(change.resolve('receiverPhone', '13800138111')).toBe('13700137000');
    expect(change.resolve('province', '广东')).toBe('浙江');
    expect(change.resolve('addressDetail', '佛山市南海区旧地址')).toBe('杭州市测试路6号');
    const labelled = receiverAddressChange('收货人：周新人', '收货人：周新人', recognized);
    expect(labelled.resolve('receiverName', '李更正')).toBe('周新人');
    expect(labelled.resolve('receiverPhone', '13800138111')).toBe('13800138111');
  });

  it('从地址中删掉姓名和电话后，保留已识别的联系人', () => {
    const change = receiverAddressChange('广东省佛山市 恒丰广场 5号', null, recognized);
    expect(change.resolve('receiverName', '王建国')).toBe('王建国');
    expect(change.resolve('receiverPhone', '13800138000')).toBe('13800138000');
    expect(change.recognized.receiverName).toBe('王建国');
  });

  it('暂时删掉电话再重新键入时，仍能区分识别结果和更正内容', () => {
    const removed = receiverAddressChange('王建国 1380013800 广东省佛山市南海区测试路2号', null, recognized);
    expect(removed.resolve('receiverPhone', '13800138000')).toBe('13800138000');
    const retyped = receiverAddressChange('王建国 13800138009 广东省佛山市南海区测试路2号', null, removed.recognized);
    expect(retyped.resolve('receiverPhone', '13800138000')).toBe('13800138009');
    expect(retyped.resolve('receiverPhone', '13800138111')).toBe('13800138111');
  });
});

describe('stripProvincePrefix', () => {
  it('drops the province the structured address already carries', () => {
    expect(stripProvincePrefix('上海市浦东新区世纪大道1号', '上海')).toBe('浦东新区世纪大道1号');
    expect(stripProvincePrefix('浙江省杭州市西湖区测试路1号', '浙江')).toBe('杭州市西湖区测试路1号');
    expect(stripProvincePrefix('广西壮族自治区南宁市青秀区', '广西')).toBe('南宁市青秀区');
    expect(stripProvincePrefix('测试路1号', null)).toBe('测试路1号');
    // A bare province name at the start may be a building or street name.
    expect(stripProvincePrefix('广东大厦1号', '广东')).toBe('广东大厦1号');
    expect(stripProvincePrefix('北京路88号', '北京')).toBe('北京路88号');
  });
});


describe('pastedTextareaValue', () => {
  function pasteEvent(text: string, current: string, start = current.length, end = start) {
    return {
      clipboardData: { getData: () => text },
      currentTarget: { value: current, selectionStart: start, selectionEnd: end },
    } as unknown as ClipboardEvent<HTMLTextAreaElement>;
  }
  it('normalizes clipboard CRLF to the LF the textarea value uses', () => {
    expect(pastedTextareaValue(pasteEvent('张三\r\n13800000000\r\n', ''))).toBe('张三\n13800000000\n');
    expect(pastedTextareaValue(pasteEvent('a\rb', ''))).toBe('a\nb');
  });
  it('inserts at the caret, replacing the selection', () => {
    expect(pastedTextareaValue(pasteEvent('X', 'abcd', 1, 3))).toBe('aXd');
    expect(pastedTextareaValue(pasteEvent('Y', 'ab', 2))).toBe('abY');
  });
});
