import {
  EditMaterialCatalogItem,
  getMaterialCatalogMetadata,
} from '@/components/business/rules/catalog/MaterialCatalogPages';
import { MaterialCategory } from '@/generated/prisma/enums';

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export function generateMetadata(props: PageProps) {
  return getMaterialCatalogMetadata(props);
}

export default function EditPaperPage(props: PageProps) {
  return EditMaterialCatalogItem({
    ...props,
    categoryScope: MaterialCategory.PAPER,
  });
}
