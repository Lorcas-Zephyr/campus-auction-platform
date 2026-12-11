import { BasicCredentials } from '@huaweicloud/huaweicloud-sdk-core';
import { HcClient } from '@huaweicloud/huaweicloud-sdk-core/HcClient.js';
import { DefaultHttpClient, type ClientOptions } from '@huaweicloud/huaweicloud-sdk-core/http/DefaultHttpClient.js';
import { LogLevel, type Logger } from '@huaweicloud/huaweicloud-sdk-core/logger/index.js';
import { FunctionGraphClient, InvokeFunctionRequest } from '@huaweicloud/huaweicloud-sdk-functiongraph';
import { AppError } from './core.js';

export type FunctionInvoker = (urn:string, payload:object)=>Promise<{status?:number;result?:string}>;

// The SDK's default error logger includes signed Authorization headers and
// request bodies. Application errors are recorded without SDK request objects.
const privateSdkLogger:Logger={debug(){},info(){},warn(){},error(){},setLevel(){},getLevel(){return LogLevel.ERROR;},setName(){}};

export function functionGraphInvoker():FunctionInvoker {
 const {HUAWEICLOUD_ACCESS_KEY:ak,HUAWEICLOUD_SECRET_KEY:sk,HUAWEICLOUD_PROJECT_ID:projectId,HUAWEICLOUD_SECURITY_TOKEN:token}=process.env;
 if(!ak||!sk||!projectId)throw new AppError(503,'CLOUD_CONFIG','尚未配置华为云调用凭证');
 const region=process.env.HUAWEICLOUD_REGION??'cn-north-4';
 if(!/^[a-z]+-[a-z]+-\d+$/.test(region))throw new AppError(503,'CLOUD_CONFIG','华为云区域配置无效');
 const credentials=new BasicCredentials().withAk(ak).withSk(sk).withProjectId(projectId);
 if(token)credentials.withSecurityToken(token);
 const endpoints=[`https://functiongraph.${region}.myhuaweicloud.com`];
 const options:ClientOptions={disableSslVerification:false,logger:privateSdkLogger,axiosRequestConfig:{timeout:5000,maxRedirects:0,maxContentLength:65536,maxBodyLength:65536}};
 const httpClient=new DefaultHttpClient(options,endpoints);
 const client=new FunctionGraphClient(new HcClient(httpClient,options).withCredential(credentials).withEndpoints(endpoints));
 return async(urn,payload)=>{
  try{return await client.invokeFunction(new InvokeFunctionRequest().withFunctionUrn(urn).withContentType('application/json').withXCFFRequestVersion('v1').withBody(payload as Record<string,object>));}
  catch{throw new AppError(503,'CLOUD_UNAVAILABLE','云端判定暂不可用，未发生资金变动');}
 };
}

export function parseFunctionResult(value:unknown):unknown {
 if(typeof value!=='string'||Buffer.byteLength(value)>65536)throw new Error('Invalid function response');
 let result=JSON.parse(value);
 if(result&&typeof result==='object'&&'statusCode' in result){
  if(result.statusCode!==200)throw new Error('Function rejected request');
  result=typeof result.body==='string'?JSON.parse(result.body):result.body;
 }
 return result;
}
