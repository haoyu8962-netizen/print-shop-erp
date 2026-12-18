import { describe, expect, it } from 'vitest';
import type { ClipboardEvent } from 'react';
import { ZTO_PROVINCE_OPTIONS } from '../../price/external-order-charges';
import { PREFECTURE_CITIES } from '../province-cities';
import {
  applyParsedReceiverFact,
  applyPartyReceiverChange,
  parseExternalReceiverDisplay,
  parsePastedReceiverAddress,
  parseReceiverAddressInput,
  pastedTextareaValue,
  checkBillingProvince,
  receiverAddressChange,
  recognizeReceiver,
  stripProvincePrefix,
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

  it.each([
    ['张广东 13800138000 新疆乌鲁木齐市测试路1号', '新疆'],
    ['张广东13800138000新疆乌鲁木齐市测试路1号', '新疆'],
    ['张广东新疆乌鲁木齐市测试路1号 13800138000', '新疆'],
    ['新疆乌鲁木齐市测试路1号 13800138000 张广东', '新疆'],
    ['江西平 13800138000 浙江杭州西湖区测试路1号', '浙江'],
    ['收货人：张三 手机：13800138000 所在地区：广东省 深圳市 南山区 详细地址：科技园1号', '广东'],
    ['张三 13800138000 广东 深圳市 南山区 上海路1号', '广东'],
    ['张三广东深圳市南山区测试路1号', '广东'],
    ['张三 13800138000 上海浦东新区测试路1号', '上海'],
    ['张三 13800138000 上海南京西路1号', '上海'],
    ['张三 13800138000 北京长安街1号', '北京'],
    ['上海徐汇 龙华西路1号 张三 13800138000', '上海'],
    ['张三 13800138000 内蒙古锡林郭勒盟锡林浩特市测试路1号', '内蒙古'],
    ['张三 13800138000 内蒙古呼伦贝尔市阿荣旗测试路1号', '内蒙古'],
    ['张三 13800138000 黑龙江西安区测试路1号', '黑龙江'],
    ['张三黑龙江牡丹江市西安区测试路1号', '黑龙江'],
    ['张三 13800138000 青海海南州共和县测试路1号', '青海'],
    ['张三 13800138000 天津市河北区中山路1号', '天津'],
    ['张三 13800138000 新疆克孜勒苏柯尔克孜自治州测试路1号', '新疆'],
    ['张三 13800138000 中国广西南宁市测试路1号', '广西'],
    ['吉林吉林市昌邑区测试路1号', '吉林'],
    ['上海上海市浦东新区测试路1号', '上海'],
  ])('姓名、道路和同名地区不影响计费省份：%s', (text, province) => {
    expect(parsePastedReceiverAddress(text).province).toBe(province);
  });

  it.each([
    ['张广东 13800138000 乌鲁木齐市天山区测试路1号'],
    ['张广东乌鲁木齐市天山区测试路1号'],
    ['江西平 13800138000 乌鲁木齐市天山区测试路1号'],
    ['江苏 13800138000 乌鲁木齐市天山区测试路1号'],
    ['北京路88号'],
    ['张三 13800138000 北京东路88号'],
    ['张三 13800138000 广东大厦1号'],
    ['张三 13800138000 广东国际大厦A区1号'],
    ['张三 13800138000 浙江大学紫金港校区'],
    ['张三 13800138000 深圳市南山区科技园1号 上海仪电'],
    ['上海仪电公司 13800138000 深圳市南山区科技园1号'],
    ['河北区中山路1号'],
    ['海南州共和县测试路1号'],
    ['张三 13800138000 香港特别行政区九龙广东道1号'],
    ['寄件 广东省深圳市南山区 收件 新疆乌鲁木齐市天山区'],
  ])('地址没有写明省份或写了两个省份时留待确认：%s', (text) => {
    expect(parsePastedReceiverAddress(text).province).toBeNull();
  });

  it.each([
    ['张三 13800138000 广东省佛山市南海区桂城街道测试路1号某某科技有限公司', '广东'],
    ['上海市徐汇区漕溪北路88号某某公司', '上海'],
    ['浙江省杭州市余杭区文一西路969号阿里巴巴集团', '浙江'],
    ['张三 13800138000 北京市海淀区测试路1号某某工作室', '北京'],
    ['张三 13800138000 广东深圳南山科技园腾讯公司', '广东'],
    ['广东深圳南山科技园腾讯公司 13800138000 张三', '广东'],
    ['张三广东深圳南山科技园1号 13800138000', '广东'],
    ['张三 13800138000 江苏省昆山市花桥镇某某公司', '江苏'],
    ['张三 13800138000 上海市某某公司', '上海'],
    ['张三 13800138000 广东省佛山市南海区测试路1号 杭州市某某公司佛山分公司', '广东'],
    ['张三 13800138000 广东省佛山市南海区测试路1号杭州市某某公司佛山分公司', '广东'],
    ['张三 13800138000 浙江苍南龙港世纪大道1号某某印刷公司', '浙江'],
    ['浙江苍南 龙港镇世纪大道1号某某印刷厂 张三 13800138000', '浙江'],
    ['张三 13800138000 河南驻马店某某中心1号楼', '河南'],
    ['张三 13800138000 北京新街口外大街19号', '北京'],
  ])('地址带公司、店铺或楼宇名称时仍识别写明的省份：%s', (text, province) => {
    expect(parsePastedReceiverAddress(text).province).toBe(province);
  });

  it.each([
    ['广东老张 13800138000 乌鲁木齐市天山区测试路1号'],
    ['湖南土菜馆 13800138000 深圳市南山区科技路1号'],
    ['广东印刷厂 13800138000 长沙市岳麓区测试路1号'],
    ['广东老张 13800138000 天山区测试路1号'],
    ['广东老张，乌鲁木齐市天山区测试路1号，13800138000'],
    ['广东老张 天山区测试路1号 13800138000'],
    ['广东老张乌鲁木齐市天山区测试路1号 13800138000'],
    ['广东老张 13800138000 乌鲁木齐天山区测试路1号'],
    ['乌鲁木齐市天山区测试路1号 13800138000 广东老张'],
    ['收货人：广东老张 电话：13800138000 地址：乌鲁木齐市天山区测试路1号'],
    ['收货人：广东老张 地址：天山区测试路1号 电话：13800138000'],
    ['广东老张 13800138000 乌鲁木齐市某某公司'],
    ['广东潮州牛肉火锅 13800138000 长沙市岳麓区测试路1号'],
    ['湖南长沙臭豆腐，深圳市南山区科技路1号，13800138000'],
    ['湖南土菜馆1号店 13800138000 南山区科技路1号'],
    ['湖南酒楼 13800138000 南山区科技路1号'],
    ['广东老张，天山区测试路1号，2单元301，13800138000'],
    ['广东老张，天山区测试路1号，丽景花园A座，13800138000'],
    ['广东老张，天山区测试路1号，某某公司，13800138000'],
    ['福建沙县小吃 13800138000 宝安区测试路1号'],
    ['云南过桥米线 13800138000 黄浦区测试路1号'],
    ['张三 13800138000 香港 九龙 广东道1号'],
    ['广东省印刷协会 13800138000 长沙市岳麓区测试路1号'],
    ['广东省佛山市某某印刷厂 长沙市岳麓区测试路1号 13800138000'],
    ['广东省佛山市某某印刷厂 13800138000 湖南省长沙市某某公司'],
    ['石家庄市某某公司 13800138000 广东老张'],
    ['广东老张 乌鲁木齐 天山区测试路1号 13800138000'],
    ['寄件 广东省深圳市南山区 收件 杭州市西湖区测试路1号'],
  ])('收货人或店名以省名开头、地址没有写省份时留待确认：%s', (text) => {
    expect(parsePastedReceiverAddress(text).province).toBeNull();
  });

  it.each([
    ['广东老张 13800138000 新疆乌鲁木齐市天山区测试路1号', '新疆'],
    ['广东老张 13800138000 新疆 天山区测试路1号', '新疆'],
    ['湖南土菜馆 13800138000 广东深圳南山区科技路1号', '广东'],
    ['佛山市南海区某某印刷厂 13800138000 湖南省长沙市岳麓区测试路1号', '湖南'],
    ['中山市小榄镇老陈灯饰 13800138000 湖南省长沙市岳麓区测试路1号', '湖南'],
    ['广东老乡会 13800138000 江苏省苏州市某某公司', '江苏'],
    ['张三 13800138000 广东 惠州市惠城区测试路1号 兰州拉面店', '广东'],
    ['金华13800138000 广东省佛山市南海区测试路1号', '广东'],
    ['收货人：广东老张 地址：浙江苍南 龙港镇世纪大道1号 电话：13800138000', '浙江'],
    ['张三 13800138000 北京 朝阳门外大街1号', '北京'],
    ['张三 13800138000 海南海口美兰区测试路1号', '海南'],
    ['某某印刷厂 13800138000 浙江苍南 龙港镇世纪大道1号', '浙江'],
    ['李女士 13800138000 上海市民生路1号', '上海'],
    ['李女士 13800138000 广西南宁市民族大道1号', '广西'],
    ['路遥 13800138000 广东深圳南山科技园腾讯公司', '广东'],
    ['区小姐广东省广州市越秀区测试路1号 13800138000', '广东'],
    ['张三天津河北区测试路1号 13800138000', '天津'],
    ['张三 13800138000 黑龙江 七台河南山区测试路1号', '黑龙江'],
    ['广东省深圳市南山区 13800138000 科技园1号', '广东'],
    ['广东某某科技有限公司 张三 13800138000 湖南省长沙市岳麓区测试路1号', '湖南'],
  ])('收货人或店名带有地名时，只按地址中的省份计费：%s', (text, province) => {
    expect(parsePastedReceiverAddress(text).province).toBe(province);
  });

  it('每个地级城市：写明省份时按该省识别，只有收货人带省名时留待确认', () => {
    expect(PREFECTURE_CITIES).toHaveLength(333);
    expect(new Set(PREFECTURE_CITIES.map(({ name }) => name)).size).toBe(333);
    const wrong: string[] = [];
    const check = (text: string, expected: string | null) => {
      const { province } = parsePastedReceiverAddress(text);
      if (province !== expected) wrong.push(`${text} => ${province}`);
    };
    for (const { name, province } of PREFECTURE_CITIES) {
      expect(ZTO_PROVINCE_OPTIONS).toContain(province);
      // “海南市”不存在，“吉林市”本身就是省名的正式写法。
      if (name === '海南' || name === '吉林') continue;
      const street = `${name}市南山区测试路1号`;
      for (const contact of ['张三', '广东老张', '贵州印刷厂', '湖南土菜馆']) {
        check(`${contact} 13800138000 ${province}${street}某某科技有限公司`, province);
        check(`${contact}，${province} ${street}，13800138000`, province);
        check(`${province}${name}市某某公司 13800138000 ${contact}`, province);
      }
      for (const contact of ['广东老张', '贵州印刷厂', '湖南土菜馆']) {
        if (contact.startsWith(province)) continue;
        check(`${contact} 13800138000 ${street}`, null);
        check(`${contact}，${street}，13800138000`, null);
        check(`${street} 13800138000 ${contact}`, null);
        check(`${contact} 13800138000 ${name}市某某公司`, null);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('以省名开头的地区文字不作为收货人，省名首字是姓氏的姓名除外', () => {
    expect(parsePastedReceiverAddress('广东深圳 南山科技园1号 张三 13800138000').receiverName).toBe('张三');
    expect(parsePastedReceiverAddress('张广东 13800138000 新疆乌鲁木齐市测试路1号').receiverName).toBe('张广东');
    expect(parsePastedReceiverAddress('江西平 13800138000 浙江杭州测试路1号').receiverName).toBe('江西平');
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
  const ORIGINAL = '王建国 13800138000 广东省佛山市南海区测试路2号';
  const recognized = recognizeReceiver(ORIGINAL);

  it('逐字键入完整收件信息后，姓名、电话和省份都取完整内容', () => {
    const typed = '欧阳建国 13800138000 黑龙江省哈尔滨市测试路2号';
    let previous = recognizeReceiver('');
    const form = { receiverName: '', receiverPhone: '', province: '' };
    for (let length = 1; length <= typed.length; length += 1) {
      const change = receiverAddressChange(typed.slice(0, length), null, previous);
      for (const fact of ['receiverName', 'receiverPhone', 'province'] as const) {
        form[fact] = change.resolve(fact, form[fact]);
      }
      previous = change.recognition;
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
    expect(change.recognition.facts.receiverName).toBe('王建国');
  });

  it('暂时删掉电话再重新键入时，仍能区分识别结果和更正内容', () => {
    const removed = receiverAddressChange('王建国 1380013800 广东省佛山市南海区测试路2号', null, recognized);
    expect(removed.resolve('receiverPhone', '13800138000')).toBe('13800138000');
    const retyped = receiverAddressChange('王建国 13800138009 广东省佛山市南海区测试路2号', null, removed.recognition);
    expect(retyped.resolve('receiverPhone', '13800138000')).toBe('13800138009');
    expect(retyped.resolve('receiverPhone', '13800138111')).toBe('13800138111');
  });
});

describe('计费省份', () => {
  const XINJIANG = '张先生 13800138000 新疆乌鲁木齐市测试路1号';
  const WITHOUT_PROVINCE = '张先生 13800138000 乌鲁木齐市天山区测试路1号';

  it('自动识别的省份跟随当前地址，地址不再写明省份时清空待确认', () => {
    const before = recognizeReceiver(XINJIANG);
    expect(receiverAddressChange('张先生 13800138000 浙江省杭州市测试路1号', null, before)
      .resolveBillingProvince('新疆')).toBe('浙江');
    expect(receiverAddressChange(WITHOUT_PROVINCE, null, before).resolveBillingProvince('新疆')).toBe('');
    expect(receiverAddressChange(WITHOUT_PROVINCE, WITHOUT_PROVINCE, before).resolveBillingProvince('新疆')).toBe('');
  });

  it('手工选择的省份在修改门牌时保留，粘贴新的收货信息时替换', () => {
    const before = recognizeReceiver(WITHOUT_PROVINCE);
    const edited = receiverAddressChange(WITHOUT_PROVINCE.replace('1号', '2号'), null, before);
    expect(edited.resolveBillingProvince('新疆')).toBe('新疆');
    expect(receiverAddressChange('天山区新测试路8号', '天山区新测试路8号', before)
      .resolveBillingProvince('新疆')).toBe('新疆');
    const another = '李先生 13900139000 广州市天河区测试路1号';
    expect(receiverAddressChange(another, another, before).resolveBillingProvince('新疆')).toBe('');
    expect(receiverAddressChange(XINJIANG, XINJIANG, before).resolveBillingProvince('广东')).toBe('新疆');
  });

  it('报价前核对所选省份与地址是否一致', () => {
    expect(checkBillingProvince('', '')).toBeNull();
    expect(checkBillingProvince(XINJIANG, '新疆')).toBeNull();
    expect(checkBillingProvince(XINJIANG, '新疆维吾尔自治区')).toBeNull();
    expect(checkBillingProvince(WITHOUT_PROVINCE, '新疆')).toBeNull();
    expect(checkBillingProvince(WITHOUT_PROVINCE, '')).toEqual({
      kind: 'missing', message: '没有从地址中识别到省份，请补充省份后再核对费用。',
    });
    expect(checkBillingProvince(XINJIANG, null)).toEqual({
      kind: 'missing', message: '地址中的省份是新疆，请补充省份后再核对费用。',
    });
    expect(checkBillingProvince(XINJIANG, '广东')).toEqual({
      kind: 'conflict', message: '地址中的省份是新疆，与当前填写的广东不同，请核对后再报价。',
    });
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

describe('applyPartyReceiverChange', () => {
  const existing = { name: '王先生', phone: '', province: '广东', city: '广州市', district: '越秀区', detail: '旧街1号' };
  const paste = (text: string, current = existing) =>
    applyPartyReceiverChange(current, receiverAddressChange(text, text, recognizeReceiver('')));

  it('街道名含省名时不改省份和已填地址', () => {
    expect(paste('北京路88号')).toEqual({ next: { ...existing, detail: '北京路88号' }, notice: null });
  });

  it('只粘贴其他省份时保留已填地址并提示补充', () => {
    const result = paste('浙江省');
    expect(result.next).toEqual(existing);
    expect(result.notice).toContain('浙江');
  });

  it('地址为空时只粘贴省份直接填入省份，不提示', () => {
    const blank = { ...existing, province: '', city: '', district: '', detail: '' };
    expect(paste('浙江省', blank)).toEqual({ next: { ...blank, province: '浙江' }, notice: null });
  });

  it('粘贴完整地址时整组替换并清空原市区', () => {
    const result = paste('浙江省杭州市西湖区测试路1号');
    expect(result.next).toMatchObject({ province: '浙江', city: '', district: '' });
    expect(result.next.detail).toContain('测试路1号');
    expect(result.notice).toBeNull();
  });

  it.each([
    ['浙江', '浙江'],
    ['北京', '北京'],
    ['内蒙古', '内蒙古'],
    ['广西壮族自治区', '广西'],
    ['地址：浙江省', '浙江'],
    ['收货地址：浙江', '浙江'],
    ['中国浙江省', '浙江'],
    ['浙江省。', '浙江'],
    ['北京市北京市', '北京'],
  ])('“%s”只写了省份，保留已填地址并提示补充', (text, province) => {
    const result = paste(text);
    expect(result.next).toEqual(existing);
    expect(result.notice).toContain(`“${province}”`);
  });

  it.each([
    ['王五 13800138000 浙江', '王五'],
    ['王五，13800138000，浙江省', '王五'],
    ['王五 浙江省 13800138000', '王五'],
    ['王五浙江省 13800138000', existing.name],
    ['收货人：王五 电话：13800138000 地址：浙江省', '王五'],
    ['13800138000 浙江', existing.name],
    ['13800138000 浙江省', existing.name],
  ])('“%s”更新识别到的联系人，不改动已填地址', (text, name) => {
    const result = paste(text);
    expect(result.next).toEqual({ ...existing, name, phone: '13800138000' });
    expect(result.notice).toContain('“浙江”');
  });

  it.each([
    ['浙江省国际大厦8楼', '国际大厦8楼'],
    ['浙江省 杭州市西湖区新路9号', '杭州市西湖区新路9号'],
    ['浙江杭州市西湖区新路9号', '浙江杭州市西湖区新路9号'],
    ['王五 13800138000 浙江省杭州市', '杭州市'],
  ])('“%s”写明了省份以外的地址，整组替换', (text, detail) => {
    const result = paste(text);
    expect(result.next).toMatchObject({ province: '浙江', city: '', district: '', detail });
    expect(result.notice).toBeNull();
  });

  it.each(['浙江省', '浙江', '地址：浙江省'])('先粘贴“%s”再在末尾粘贴其余地址，省份与详细地址一起替换', (first) => {
    const before = receiverAddressChange(first, first, recognizeReceiver(''));
    const kept = applyPartyReceiverChange(existing, before);
    expect(kept.next).toEqual(existing);
    const rest = '杭州市西湖区新路9号';
    const result = applyPartyReceiverChange(
      kept.next, receiverAddressChange(`${first}${rest}`, rest, before.recognition),
    );
    expect(result.next).toMatchObject({ province: '浙江', city: '', district: '' });
    expect(result.next.detail).toContain(rest);
    expect(result.notice).toBeNull();
  });

  it('与当前相同的省份重复粘贴不提示、不清空市区', () => {
    expect(paste('广东省')).toEqual({ next: existing, notice: null });
  });
});
