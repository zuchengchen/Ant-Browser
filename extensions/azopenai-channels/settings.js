export const channelTiers = [
  { value: 'build', label: 'Build（权重 5）', weight: 5 },
  { value: 'launch', label: 'Launch（权重 30）', weight: 30 },
  { value: 'grow', label: 'Grow（权重 50）', weight: 50 },
];

export const defaultChannelSettings = Object.freeze({ type: 1, name: '1', tier: 'grow' });

export function normalizeChannelSettings(raw = defaultChannelSettings) {
  const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
  if (!name || /[\r\n]/.test(name)) throw new Error('请填写单行渠道名称。');
  if (!channelTiers.some(item => item.value === raw.tier)) throw new Error('请选择渠道等级。');
  return { type: 1, name, tier: raw.tier };
}
