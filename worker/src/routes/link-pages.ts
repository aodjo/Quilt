import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { attachUser } from '../middleware/auth';
import { getPage,getPageContent } from '../db/pages';
import { linkPermission,pagePermission } from '../db/permissions';

export const linkPagesRouter=new Hono<AppEnv>();
linkPagesRouter.get('/:id',attachUser(),async c=>{
  c.header('Cache-Control','no-store');c.header('X-Robots-Tag','noindex, nofollow');c.header('Vary','Cookie');
  const page=await getPage(c.env.DB,c.req.param('id'));
  if(!page||!await linkPermission(c.env.DB,page))return c.json({error:c.get('t')('errors.notFound')},404);
  const content=await getPageContent(c.env.DB,page.id),user=c.get('user');
  return c.json({id:page.id,title:page.title,type:page.type,icon:page.icon,cover:page.cover,content:content?.content??'',
    permission:user?await pagePermission(c.env.DB,user.id,page):'view'});
});
