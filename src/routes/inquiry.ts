import { Router } from 'express';
import multer from 'multer';
import { isIP } from 'node:net';
import { systemSender, systemTransport } from '../services/system-mail';

const router = Router();
const recipients = ['kimch@monorama.kr', 'jyjsoo@jyjglobal.com'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: 10 * 1024 * 1024, fields: 7, fieldSize: 32000, fieldNameSize: 32 },
}).single('attachment');

const requests = new Map<string,number>();
let windowEnd = 0;
function permit(ip:string) {
  if (Date.now() >= windowEnd) {
    requests.clear();
    windowEnd = Date.now() + 60000;
  }
  const count = requests.get(ip) || 0;
  if (count >= 5 || requests.size >= 5000) return false;
  requests.set(ip,count+1);
  return true;
}

function attachmentType(filename:string, body:Buffer) {
  if (/\.pdf$/i.test(filename) && body.subarray(0,5).toString()==='%PDF-') return 'application/pdf';
  if (/\.jpe?g$/i.test(filename) && body.subarray(0,3).toString('hex')==='ffd8ff') return 'image/jpeg';
  if (/\.png$/i.test(filename) && body.subarray(0,8).toString('hex')==='89504e470d0a1a0a') return 'image/png';
}

router.post('/', (req,res)=>{
  const fail=(error:string,status=400)=>res.status(status).json({ok:false,error});
  if (req.get('sec-fetch-site')==='cross-site') return fail('홈페이지에서 문의해 주세요.',403);
  if (!req.is('multipart/form-data')) return fail('문의 양식으로 제출해 주세요.');
  const remote=req.socket.remoteAddress || '';
  const forwarded=req.get('x-forwarded-for')?.split(',').pop()?.trim();
  const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote);
  if (!permit(local && forwarded && isIP(forwarded) ? forwarded : remote))
    return fail('요청이 많습니다. 1분 뒤 다시 시도해 주세요.',429);
  upload(req,res,async error=>{
    if (error) return fail(error.code==='LIMIT_FILE_SIZE'?'첨부파일은 최대 10MB입니다.':'문의 항목과 첨부파일을 확인해 주세요.');
    const read=(key:string)=>typeof req.body[key]==='string'?req.body[key].trim():'';
    const type=read('type'), title=read('title'), content=read('content');
    const name=read('name'), phone=read('phone'), mobile=read('mobile'), email=read('email');
    if (!['이용문의','제휴문의'].includes(type)) return fail('문의 구분을 선택해 주세요.');
    if (!title || !content || title.length>150 || content.length>5000) return fail('제목과 내용을 확인해 주세요.');
    if (!(name||phone||mobile||email)) return fail('연락처 항목 중 하나 이상을 입력해 주세요.');
    if (name.length>80 || [name,title,phone,mobile,email].some(v=>/[\r\n\x00]/.test(v))) return fail('입력 내용을 확인해 주세요.');
    if ([phone,mobile].some(v=>v && !/^(?:\d{8,11}|\d{4}-\d{4}|\d{2,3}-\d{3,4}-\d{4})$/.test(v)))
      return fail('전화번호와 휴대폰 번호를 확인해 주세요.');
    if (email && (email.length>254 || !/^[^\s@<>,;:"]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email))) return fail('이메일 주소를 확인해 주세요.');
    const attachments=[];
    if (req.file) {
      const raw=req.file.originalname;
      const decoded=Buffer.from(raw,'latin1').toString('utf8');
      const filename=(decoded.includes('\uFFFD') || /[^\x00-\xff]/.test(raw)?raw:decoded).replace(/[\x00-\x1f\\/]/g,'_');
      const contentType=attachmentType(filename,req.file.buffer);
      if (!contentType) return fail('PDF, JPG, PNG 파일만 첨부할 수 있습니다.');
      attachments.push({filename,contentType,content:req.file.buffer});
    }
    try {
      const result=await systemTransport().sendMail({
        from:systemSender, to:recipients, replyTo:email || undefined,
        subject:'[KmediCore '+type+'] '+title,
        text:[type+' | '+title,'','이름  '+(name||'-'),'전화번호  '+(phone||'-'),
          '휴대폰 번호  '+(mobile||'-'),'이메일  '+(email||'-'),'',content].join('\n'),
        attachments, disableFileAccess:true, disableUrlAccess:true
      });
      if (result.rejected?.length || result.accepted?.length!==recipients.length)
        return fail('일부 수신처에 전달되지 않았습니다. 홈페이지 하단 이메일로 문의해 주세요.',502);
      res.json({ok:true});
    } catch {
      fail('문의 전송에 실패했습니다. 잠시 후 다시 시도해 주세요.',502);
    }
  });
});
export default router;
