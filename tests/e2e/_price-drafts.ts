import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';

const exec = promisify(execFile);

/** 取消计划版本、放弃草稿，使两个价目都只剩当前版本；create 时再各建一份草稿。 */
export async function resetPriceDrafts(create: boolean): Promise<{ PROCESSING: string; LOGISTICS: string }> {
  assertActivatedE2eDatabase();
  const { stdout } = await exec(process.execPath, ['--conditions=react-server', '--import', 'tsx', '-e', `
    const {db}=require('./lib/db.ts'); const admin=require('./lib/price/customer-price-book-admin.ts');
    (async()=>{
      const actor=await db.user.findUniqueOrThrow({where:{username:'e2e-owner'}});
      for(const book of await admin.listCustomerPriceBookVersionsAndDrafts()){
        if(book.status==='SCHEDULED') await admin.cancelScheduledCustomerPriceBook({
          priceBookId:book.id,expectedUpdatedAt:new Date(book.updatedAt),reason:'清理调价草稿测试'},actor);
        if(book.status==='DRAFT') await admin.discardCustomerPriceBookDraft({
          priceBookId:book.id,expectedDraftUpdatedAt:new Date(book.updatedAt)},actor);
      }
      const ids={};
      if(${create}) for(const purpose of ['PROCESSING','LOGISTICS']){
        ids[purpose]=(await admin.createCustomerPriceBookDraft({purpose,changeReason:'检查调价草稿'},actor)).id;
      }
      console.log(JSON.stringify(ids));
    })().finally(()=>db.$disconnect());`], { env: process.env });
  return JSON.parse(stdout) as { PROCESSING: string; LOGISTICS: string };
}
