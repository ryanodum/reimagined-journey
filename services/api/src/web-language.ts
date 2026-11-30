import {GraphQLError} from 'graphql';
import {authorize,authorizeNamed} from '../../../packages/policy/src/index.ts';
import {withStaffContext,type ApiContext} from './staff-context.ts';

export const webLanguageSchema = `
enum WebLanguage { en es }
extend type Query { webLanguage:WebLanguage! }
extend type Mutation { setWebLanguage(language:WebLanguage!, expected:WebLanguage!):WebLanguage! }
`;

type Locale = 'en'|'es';
async function preference(ctx:ApiContext,change?:{language:Locale;expected:Locale}) {
  return withStaffContext(ctx,!!change,async(db,policy)=>{
    const {tenantId,memberId}=ctx.actor;
    const request={featureId:'EXT-009',surface:'api' as const,target:{id:memberId,ownerId:memberId,tenantId}};
    const decision=change?authorize(policy,{...request,operation:'write'}):authorizeNamed(policy,'readOwnWebLanguage',{...request,operation:'read'});
    if(!decision.allowed) throw new GraphQLError('Your role does not have access to this action.',{extensions:{code:'FORBIDDEN'}});
    if(!change){
      const result=await db.query<{language:Locale}>('SELECT preferred_locale language FROM members WHERE tenant_id=$1 AND id=$2',[tenantId,memberId]);
      return result.rows[0].language;
    }
    const result=await db.query<{language:Locale|null}>('SELECT fsm.set_own_web_language($1,$2) language',[change.language,change.expected]);
    if(!result.rows[0].language) throw new GraphQLError('Your language changed in another session. Reload and try again.',{extensions:{code:'CONFLICT'}});
    return result.rows[0].language;
  });
}
export const webLanguageResolvers={
  Query:{webLanguage:(_:unknown,_args:unknown,ctx:ApiContext)=>preference(ctx)},
  Mutation:{setWebLanguage:(_:unknown,args:{language:Locale;expected:Locale},ctx:ApiContext)=>preference(ctx,args)},
};
