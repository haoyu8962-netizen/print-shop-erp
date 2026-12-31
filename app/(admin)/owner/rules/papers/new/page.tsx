import { NewMaterialCatalogItem } from '@/components/business/rules/catalog/MaterialCatalogPages';
import { MaterialCategory } from '@/generated/prisma/enums';

export const metadata = {
  title: '新建纸张 · 规则配置中心',
};

export default function NewPaperPage() {
  return NewMaterialCatalogItem({
    categoryScope: MaterialCategory.PAPER,
  });
}
