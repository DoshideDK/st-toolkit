/**
 * 分支搜索器条目位置徽章与指示点样式映射（列表卡片、分支树与预览栏共用）。
 */

export function resolveEntryLocation(entry) {
  if (entry?.isOnCurrentMainline) {
    return {
      label: '当前主线',
      dotClass: 'bg-[#4ade80] shadow-[0_0_6px_rgba(74,222,128,0.55)]',
      badgeClass: 'bg-[rgba(74,222,128,0.16)] text-[#86efac]',
    };
  }
  if (entry?.isSameFloorAltSwipe) {
    return {
      label: '同层 Swipe',
      dotClass: 'bg-[#60a5fa]',
      badgeClass: 'bg-[rgba(96,165,250,0.18)] text-[#93c5fd]',
    };
  }
  return {
    label: '隐藏分支',
    dotClass: 'bg-[#c084fc]',
    badgeClass: 'bg-[rgba(192,132,252,0.18)] text-[#d8b4fe]',
  };
}
